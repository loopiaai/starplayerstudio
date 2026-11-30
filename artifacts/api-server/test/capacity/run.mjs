import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildCapacityBundle, serverDir } from "./build.mjs";

const exec = promisify(execFile);
const workspace = path.resolve(serverDir, "../..");
const args = process.argv.slice(2);
const smoke = args.includes("--smoke");
assert(args.every(a => a === "--smoke"), "Only --smoke is supported; bounds are intentional");
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outputDir = path.join(workspace, "generated-artifacts/capacity", runId);
await mkdir(outputDir, { recursive: true });
const bundlePath = path.join(outputDir, "scenario.mjs");
const built = await buildCapacityBundle(bundlePath);
const inputs = Object.keys(built.metafile.inputs);
assert(!inputs.some(f => /\/(pg|@clerk|@google|@anthropic|@replit\/connectors-sdk)\//.test(f)),
  "Live DB/auth/provider SDK entered offline bundle");
await writeFile(path.join(outputDir, "bundle-inputs.json"), JSON.stringify(inputs, null, 2));
const pipelinePath = path.join(serverDir, "src/lib/commentaryPipeline.ts");
const pipelineHash = createHash("sha256").update(await readFile(pipelinePath)).digest("hex");
const fixtures = path.join(outputDir, "fixtures");
await mkdir(fixtures);
const clipSeconds = smoke ? 10 : 30;
const width = smoke ? 640 : 1280, height = smoke ? 360 : 720;
// Fixtures are generated locally, not uploaded, downloaded or customer-derived.
const fixtureEnv = { PATH: process.env.PATH, LANG: "C.UTF-8" };
await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=25`,
  "-f", "lavfi", "-i", "sine=frequency=120:sample_rate=44100",
  "-t", String(clipSeconds), "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
  "-crf", "24", "-c:a", "aac", path.join(fixtures, "source.mp4")],
{ timeout: 120_000, env: fixtureEnv });
await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
  "sine=frequency=440:sample_rate=44100", "-t", "1.5", "-c:a", "libmp3lame", path.join(fixtures, "voice.mp3")],
{ timeout: 20_000, env: fixtureEnv });
const tryRead = file => readFile(file, "utf8").then(s => s.trim()).catch(() => null);
const machine = {
  recordedAt: new Date().toISOString(), platform: os.platform(), release: os.release(),
  architecture: os.arch(), cpuModel: os.cpus()[0]?.model, hostLogicalCpus: os.cpus().length,
  availableParallelism: os.availableParallelism(), hostMemoryBytes: os.totalmem(),
  cgroupCpuMax: await tryRead("/sys/fs/cgroup/cpu.max"),
  cgroupMemoryMax: await tryRead("/sys/fs/cgroup/memory.max"),
  cgroupMemoryCurrentAtStart: await tryRead("/sys/fs/cgroup/memory.current"),
  node: process.version, ffmpeg: (await exec("ffmpeg", ["-version"], { env: fixtureEnv })).stdout.split("\n")[0],
  pipelineSha256: pipelineHash,
  baselineWorkerConcurrency: 3, workerPollMs: 2500, leaseMs: 120000,
  heartbeatMs: 25000, attemptDeadlineMs: 2700000,
  isolation: "Fresh child process per scenario, allowlisted environment, in-memory database, loopback-only sockets, no live SDKs",
};
// Account for ffmpeg/ffprobe as well as Node; Node heap alone is misleading.
async function processTreeMemory(rootPid) {
  const rows = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const status = await tryRead(`/proc/${pid}/status`);
    if (!status) continue;
    rows.push({ pid: Number(pid), ppid: Number(status.match(/^PPid:\s+(\d+)/m)?.[1]),
      rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024 });
  }
  const included = new Set([rootPid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) if (included.has(row.ppid) && !included.has(row.pid)) {
      included.add(row.pid); changed = true;
    }
  }
  return { treeRssBytes: rows.filter(r => included.has(r.pid)).reduce((sum, r) => sum + r.rss, 0),
    nodeRssBytes: rows.find(r => r.pid === rootPid)?.rss ?? 0,
    descendants: included.size - 1 };
}

const concurrencyLevels = smoke ? [1] : [1, 2, 3, 4, 6];
const repetitions = smoke ? 1 : 2;
const results = [];
await writeFile(path.join(outputDir, "machine.json"), JSON.stringify(machine, null, 2));
// One complete run is capped at 25 minutes, each scenario at 120 seconds
// (smoke) / 180 seconds (matrix), RSS at 2 GiB including child media tools.
const runStarted = Date.now();
let activeChild;
const stopActiveChild = () => {
  if (activeChild) { try { process.kill(-activeChild.pid, "SIGKILL"); } catch {} }
};
const onInterrupt = () => { stopActiveChild(); process.exit(130); };
process.once("SIGINT", onInterrupt);
process.once("SIGTERM", onInterrupt);
process.once("exit", stopActiveChild);
const totalTimeout = setTimeout(() => {
  stopActiveChild();
  console.error("Run-wide 25-minute capacity budget reached");
  process.exit(1);
}, 25 * 60_000);
for (const concurrency of concurrencyLevels) {
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    assert(Date.now() - runStarted < 25 * 60_000, "Run-wide time budget reached");
    const label = `c${concurrency}-r${repetition}`;
    const resultPath = path.join(outputDir, `${label}.json`);
    const settings = { concurrency, repetition, jobs: smoke ? 2 : 12,
      clipSeconds, width, height, dbDelayMs: 2, providerDelayMs: smoke ? 10 : 100,
      apiIntervalMs: 300, timeoutMs: smoke ? 120_000 : 180_000 };
    const child = spawn(process.execPath, [bundlePath], {
      cwd: outputDir, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...fixtureEnv, NODE_ENV: "production",
        WORKER_CONCURRENCY: String(concurrency), COMMENTARY_MODE: "premium",
        PREMIUM_LISTEN_CHECK: "on", MATCHDAY_ASSETS_DIR: path.join(serverDir, "assets"),
        CAPACITY_SETTINGS: JSON.stringify(settings), CAPACITY_FIXTURES: fixtures, CAPACITY_RESULT: resultPath },
    });
    activeChild = child;
    let stderr = "", stdout = "", guard = null, peakTree = 0, peakNode = 0, peakDescendants = 0;
    const memorySamples = [];
    child.stderr.on("data", b => { stderr = (stderr + b).slice(-16000); });
    child.stdout.on("data", b => { stdout = (stdout + b).slice(-16000); });
    const killTree = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const timeout = setTimeout(() => { guard = "wall-time"; killTree(); }, settings.timeoutMs + 10_000);
    const scenarioStart = performance.now();
    let sampling = false;
    const sample = async () => {
      if (sampling) return;
      sampling = true;
      try {
        const memory = await processTreeMemory(child.pid);
        memorySamples.push({ elapsedMs: performance.now() - scenarioStart, ...memory });
        peakTree = Math.max(peakTree, memory.treeRssBytes);
        peakNode = Math.max(peakNode, memory.nodeRssBytes);
        peakDescendants = Math.max(peakDescendants, memory.descendants);
        if (memory.treeRssBytes > 2 * 1024 ** 3) { guard = "2-GiB-tree-RSS"; killTree(); }
      } finally { sampling = false; }
    };
    const timer = setInterval(() => { void sample(); }, 200);
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    clearInterval(timer); clearTimeout(timeout);
    // Reap any lingering grandchildren even after assertion failures.
    killTree();
    activeChild = undefined;
    const result = JSON.parse(await readFile(resultPath, "utf8").catch(() => "{}"));
    Object.assign(result, { label, settings, exitCode: code, signal, guard,
      memory: { peakTreeRssBytes: peakTree, peakNodeRssBytes: peakNode, peakDescendants, sampleIntervalMs: 200 },
      stderr, stdout });
    result.passed = code === 0 && !guard && result.completed === settings.jobs &&
      result.failed === 0 && result.api?.errors === 0 && result.api.p95Ms < 250 &&
      result.activePeak === concurrency;
    await writeFile(path.join(outputDir, `${label}-memory.json`), JSON.stringify(memorySamples));
    await writeFile(resultPath, JSON.stringify(result, null, 2));
    results.push(result);
    const show = (value, digits, unit = "") => Number.isFinite(value) ? `${value.toFixed(digits)}${unit}` : "not captured";
    console.log(`${label}: ${result.passed ? "PASS" : result.guard ?? "FAIL"}; drain=${show(result.drainMs, 0, "ms")}; clips/min=${show(result.throughputPerMinute, 2)}; API p95=${show(result.api?.p95Ms, 1, "ms")}; tree RSS=${(peakTree / 1024 ** 2).toFixed(0)}MiB`);
    // Never increase pressure after a timeout, failure or resource guard.
    if (!result.passed) break;
  }
  if (!results.at(-1).passed) break;
}
const summary = {
  machine, smoke, thresholds: { apiP95Ms: 250, treeRssBytes: 2 * 1024 ** 3,
    scenarioTimeoutMs: smoke ? 120_000 : 180_000, totalBudgetMs: 25 * 60_000 },
  results: results.map(({ requests, queueSamples, jobMetrics, ...summary }) => ({
    ...summary,
    jobMetrics: { maxQueueWaitMs: Math.max(...(jobMetrics ?? []).map(j => j.queueWaitMs)),
      maxEndToEndMs: Math.max(...(jobMetrics ?? []).map(j => j.endToEndMs)),
      serviceMs: (jobMetrics ?? []).map(j => j.serviceMs) },
  })),
};
await writeFile(path.join(outputDir, "summary.json"), JSON.stringify(summary, null, 2));
// Media, including full source copies, are disposable. Timing evidence remains.
await rm(fixtures, { recursive: true, force: true });
await rm(path.join(outputDir, ".data"), { recursive: true, force: true });
clearTimeout(totalTimeout);
console.log(`Evidence: ${path.relative(workspace, outputDir)}`);
assert(results.length === concurrencyLevels.length * repetitions && results.every(r => r.passed),
  "Capacity run did not complete its bounded matrix; inspect recorded evidence");
