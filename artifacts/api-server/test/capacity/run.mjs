import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildCapacityBundle, serverDir } from "./build.mjs";
import { probeVideo } from "../../src/lib/mediaTools.ts";

const exec = promisify(execFile);
const workspace = path.resolve(serverDir, "../..");
const args = process.argv.slice(2);
const smoke = args.includes("--smoke");
const upperBound = args.includes("--upper-bound");
assert(args.every(a => a === "--smoke" || a === "--upper-bound") &&
  !(smoke && upperBound), "Choose either --smoke or --upper-bound; bounds are intentional");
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
// Fixtures are generated locally, not uploaded, downloaded or customer-derived.
const fixtureEnv = { PATH: process.env.PATH, LANG: "C.UTF-8" };
const probeFixture = async (file, profile) => {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_streams", "-show_format",
    "-of", "json", file], { timeout: 20_000, env: fixtureEnv });
  const data = JSON.parse(stdout);
  const video = data.streams.find(stream => stream.codec_type === "video");
  assert(video, `${profile}: generated fixture must contain video`);
  const sizeBytes = Number(data.format.size);
  const durationSeconds = Number(data.format.duration);
  assert(Number.isSafeInteger(sizeBytes) && sizeBytes > 0, `${profile}: fixture size missing`);
  assert(durationSeconds >= 10 && durationSeconds <= 30, `${profile}: fixture duration outside upload limit`);
  assert(video.width <= 3840 && video.height <= 3840, `${profile}: fixture dimensions outside upload limit`);
  assert(sizeBytes <= 100 * 1024 * 1024, `${profile}: fixture exceeds the upload size limit`);
  const uploadProbe = await probeVideo(file);
  assert(uploadProbe.durationSeconds >= 10 && uploadProbe.durationSeconds <= 30,
    `${profile}: production probe rejects duration`);
  assert(uploadProbe.width <= 3840 && uploadProbe.height <= 3840,
    `${profile}: production probe rejects dimensions`);
  const rotation = video.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation ?? 0;
  let packetDeltaMs = null;
  if (profile === "hevc-4k-rotated-vfr") {
    assert(Math.abs(rotation) === 90, `${profile}: rotation metadata missing`);
    const packets = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0",
      "-show_packets", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file],
    { timeout: 30_000, env: fixtureEnv });
    const times = packets.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)
      .map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    const deltas = times.slice(1).map((time, index) => time - times[index]);
    assert(deltas.every(delta => delta > 0), `${profile}: packet timestamps are not strictly increasing`);
    const distinctDeltas = [...new Set(deltas.map(delta => delta.toFixed(6)))];
    assert(distinctDeltas.length > 1, `${profile}: variable frame timestamps not preserved`);
    packetDeltaMs = {
      minimum: Math.min(...deltas) * 1000,
      maximum: Math.max(...deltas) * 1000,
      distinctIntervals: distinctDeltas.length,
    };
  }
  return {
    id: profile, fileName: path.basename(file), sizeBytes, durationSeconds,
    width: video.width, height: video.height, codec: video.codec_name,
    pixelFormat: video.pix_fmt, frameRate: video.r_frame_rate,
    averageFrameRate: video.avg_frame_rate,
    rotation,
    packetDeltaMs,
    uploadProbe,
  };
};
let inputProfiles;
if (upperBound) {
  const h264Path = path.join(fixtures, "phone-4k-large.mp4");
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=120:sample_rate=44100",
    "-t", "30", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
    "-b:v", "27M", "-minrate", "27M", "-maxrate", "27M", "-bufsize", "54M",
    "-x264-params", "nal-hrd=cbr:force-cfr=1", "-c:a", "aac", "-b:a", "128k",
    h264Path], { timeout: 240_000, env: fixtureEnv });
  const hevcPath = path.join(fixtures, "phone-4k-hevc-rotated-vfr.mov");
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-display_rotation:v:0", "90", "-noautorotate",
    "-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=180:sample_rate=44100",
    "-vf", "setpts='N/(30*TB)+0.012/TB*sin(N*0.15)'", "-t", "30",
    "-fps_mode", "vfr", "-c:v", "libx265", "-preset", "ultrafast",
    "-x265-params", "pools=2:frame-threads=1", "-b:v", "8M",
    "-c:a", "aac", "-b:a", "128k",
    hevcPath], { timeout: 300_000, env: fixtureEnv });
  inputProfiles = [
    await probeFixture(h264Path, "h264-4k-near-100mb"),
    await probeFixture(hevcPath, "hevc-4k-rotated-vfr"),
  ];
} else {
  const width = smoke ? 640 : 1280, height = smoke ? 360 : 720;
  const sourcePath = path.join(fixtures, "source.mp4");
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=25`,
    "-f", "lavfi", "-i", "sine=frequency=120:sample_rate=44100",
    "-t", String(clipSeconds), "-c:v", "libx264", "-threads", "2", "-preset", "veryfast",
    "-crf", "24", "-c:a", "aac", sourcePath],
  { timeout: 120_000, env: fixtureEnv });
  inputProfiles = [await probeFixture(sourcePath, "baseline")];
}
await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
  "sine=frequency=440:sample_rate=44100", "-t", upperBound ? "0.75" : "1.5",
  "-c:a", "libmp3lame", path.join(fixtures, "voice.mp3")],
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
await writeFile(path.join(outputDir, "input-profiles.json"), JSON.stringify(inputProfiles, null, 2));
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

const concurrencyLevels = smoke ? [1] : upperBound ? [1, 2, 3] : [1, 2, 3, 4, 6];
const repetitions = smoke ? 1 : 2;
const results = [];
await writeFile(path.join(outputDir, "machine.json"), JSON.stringify(machine, null, 2));
// Upper-bound 4K scenarios get a longer but still hard per-scenario ceiling.
const scenarioTimeoutMs = smoke ? 120_000 : upperBound ? 900_000 : 180_000;
const totalBudgetMs = upperBound ? 45 * 60_000 : 25 * 60_000;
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
  console.error(`Run-wide ${Math.round(totalBudgetMs / 60_000)}-minute capacity budget reached`);
  process.exit(1);
}, totalBudgetMs);
for (const concurrency of concurrencyLevels) {
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    assert(Date.now() - runStarted < totalBudgetMs, "Run-wide time budget reached");
    const label = `c${concurrency}-r${repetition}`;
    const resultPath = path.join(outputDir, `${label}.json`);
    const settings = { concurrency, repetition, jobs: smoke ? 2 : upperBound ? 3 : 12,
      clipSeconds, width: inputProfiles[0].width, height: inputProfiles[0].height,
      inputProfiles, scriptLines: upperBound ? 24 : 3,
      voiceDurationSeconds: upperBound ? 0.75 : 1.5, dbDelayMs: 2,
      providerDelayMs: smoke ? 10 : 100,
      apiIntervalMs: 300, timeoutMs: scenarioTimeoutMs };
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
  machine, smoke, upperBound, inputProfiles,
  thresholds: { apiP95Ms: 250, treeRssBytes: 2 * 1024 ** 3,
    scenarioTimeoutMs, totalBudgetMs },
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
