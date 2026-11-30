import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const input = path.resolve(process.argv[2] ?? "");
assert(input.includes(`${path.sep}generated-artifacts${path.sep}capacity${path.sep}`) &&
  path.basename(input) === "summary.json", "Pass a generated capacity summary.json");
const report = JSON.parse(await readFile(input, "utf8"));
assert(!report.smoke, "A smoke run cannot produce an operating-limit report");
const { machine: m, results } = report;
const upperBound = report.upperBound === true;
const escape = value => String(value ?? "—").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const num = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : "—";
const rows = results.map(r => `<tr>
  <td>${r.settings.concurrency} / ${r.settings.repetition}</td>
  <td>${r.completed === undefined ? "Not captured" : `${r.completed}/${r.settings.jobs}`}</td>
  <td>${num(r.drainMs / 1000)}</td><td>${num(r.throughputPerMinute, 2)}</td>
  <td>${num(r.api?.p95Ms)}</td><td>${num(r.api?.p99Ms)}</td>
  <td>${num(r.memory.peakTreeRssBytes / 1024 ** 2, 0)}</td>
  <td>${num(r.memory.peakNodeRssBytes / 1024 ** 2, 0)}</td>
  <td>${escape(r.passed ? "Pass" : r.guard ?? "Failed threshold")}</td></tr>`).join("");
const passedBaseline = results.filter(r => r.settings.concurrency === 3 && r.passed).length === 2;
const failures = results.filter(r => !r.passed);
const atBaseline = results.filter(r => r.settings.concurrency === 3 && r.passed);
const oneSlotRuns = results.filter(r => r.settings.concurrency === 1 && r.passed);
const qualifiedOneSlot = oneSlotRuns.length === 2;
const guardedAtTwo = results.find(r => r.settings.concurrency === 2 && r.guard === "2-GiB-tree-RSS");
const baselineRate = Math.min(...atBaseline.map(r => r.throughputPerMinute));
const totalJobs = results.reduce((sum, r) => sum + (r.completed ?? 0), 0);
const totalApi = results.reduce((sum, r) => sum + (r.api?.count ?? 0), 0);
const totalErrors = results.reduce((sum, r) => sum + (r.api?.errors ?? 0), 0);
const memoryLimitGiB = Number(m.cgroupMemoryMax) / 1024 ** 3;
const atFour = results.filter(r => r.settings.concurrency === 4 && r.passed);
const mean = rows => rows.reduce((sum, r) => sum + r.throughputPerMinute, 0) / rows.length;
const comparison = !upperBound && passedBaseline && atFour.length === 2 ? `
<p>Across the two repetitions, mean synthetic throughput rose from ${num(mean(atBaseline), 2)}
at three slots to ${num(mean(atFour), 2)} at four slots: about ${num((mean(atFour) / mean(atBaseline) - 1) * 100)}%.
Peak sampled process-tree memory rose by about ${num((Math.max(...atFour.map(r => r.memory.peakTreeRssBytes)) /
Math.max(...atBaseline.map(r => r.memory.peakTreeRssBytes)) - 1) * 100)}%.
Any setting change needs separate approval; these synthetic figures do not certify a higher
paid-order rate with real providers and a real database.
${results.some(r => r.settings.concurrency === 6 && r.guard === "2-GiB-tree-RSS")
  ? "The six-slot probe crossed the 2 GiB test guard; that is not proof that the machine's full allocation cannot run six."
  : "The test does not certify an increased setting against real provider and database behavior."}</p>` : "";
const upperBoundComparison = upperBound && qualifiedOneSlot ? `
<p>Both one-slot upper-bound repetitions completed all three jobs. The first
two-slot probe crossed the 2 GiB tree-RSS guard at ${num(guardedAtTwo?.memory.peakTreeRssBytes / 1024 ** 2, 0)} MiB, so the three-slot probe was not run. This is a conservative test stop, not proof of machine exhaustion.
The earlier report's one-slot workload used 12 queued 720p/three-line jobs;
this probe used three queued 4K/24-line jobs. Drain and throughput are not
like-for-like, and any difference combines media and script changes.</p>` : "";
const workloadDescription = upperBound
  ? `Two locally generated 30-second 3840×2160 fixtures were alternated through every scenario: near-100-MiB H.264, and HEVC with rotation metadata and variable frame timestamps. Each used 24 synthetic commentary lines, the production schema maximum, and 0.75-second tone audio rather than generated speech; fixture byte counts and FFprobe metadata are retained in input-profiles.json.`
  : `A locally generated moving test pattern, 30 seconds, 1280×720, 25 fps, synthetic original audio; three 1.5-second voice tones per job. These are not spoken commentary, real phone media, difficult scripts or a quality/listening approval.`;
const scriptDescription = upperBound
  ? "The adapter generated 24 evenly distributed short synthetic lines per job, matching the production maximum."
  : "The adapter generated three short synthetic lines per job.";
const concurrencyDescription = upperBound
  ? "planned levels 1, 2 and 3 (stopped after the two-slot guard)"
  : "1, 2, 3, 4 and 6";
const jobsPerScenario = upperBound ? 3 : 12;
const maximumConcurrentJobs = upperBound ? "three" : "six";
const scenarioDeadline = upperBound ? "900 seconds" : "180 seconds";
const runDeadline = upperBound ? "45 minutes" : "25 minutes";
const recommendationTitle = upperBound
  ? qualifiedOneSlot
    ? "Proposed upper-bound ceiling: one simultaneous clip on the tested machine."
    : "Maximum-input capacity was not qualified; do not raise the operating limit."
  : passedBaseline
    ? "Proposed initial ceiling: three clips processing at once on one tested-size server."
    : "The default concurrency was not fully qualified; do not approve a higher operating limit.";
const recommendationNotice = upperBound
  ? qualifiedOneSlot
    ? "Both one-slot runs passed; the two-slot probe crossed the 2 GiB guard. No live setting changed. Treat one slot as a provisional limit for these synthetic maximum-input/dense-script workloads only, pending approval."
    : "Inspect the failed or incomplete maximum-input scenarios before setting an operating limit. No live setting changed."
  : passedBaseline
    ? "Keep the existing default of three; do not raise it from synthetic results alone."
    : "Inspect the failed or incomplete scenarios before deciding on an operating setting.";
const oneSlotMeanDrainSeconds = oneSlotRuns.reduce((sum, r) => sum + r.drainMs, 0) /
  Math.max(oneSlotRuns.length, 1) / 1000;
const recommendationDetail = upperBound
  ? qualifiedOneSlot
    ? `The mean one-slot synthetic batch drain was ${num(oneSlotMeanDrainSeconds, 1)} seconds for three jobs; peak tree RSS reached ${num(Math.max(...oneSlotRuns.map(r => r.memory.peakTreeRssBytes)) / 1024 ** 2, 0)} MiB. Do not change the worker setting until the proposed maximum-input limit is approved.`
    : "No maximum-input concurrency limit is qualified by the completed scenarios."
  : passedBaseline
    ? `Both default-concurrency scenarios passed; the slower achieved ${num(baselineRate, 2)} synthetic clips/min.`
    : "No recommendation above the currently configured worker default is supported.";
const queuedAndRepeats = upperBound
  ? "Two one-slot runs completed; one two-slot probe hit the guard and stopped the matrix before three slots."
  : "Two repetitions per level were planned.";
const method = `
<h2>What was measured</h2>
<p>Increasing concurrency ${concurrencyDescription}, with ${jobsPerScenario} queued jobs per scenario.
${queuedAndRepeats}
Each repetition used a fresh process. The real worker polls every 2.5 seconds; the real supervisor,
lease heartbeat, fenced updates and pipeline transitions executed. Queue drain includes the initial
poll and later polling gaps. No production data or paid provider requests were used.</p>
<p>Fixtures: ${workloadDescription} ${scriptDescription} The actual premium line-by-line placement, audio probes,
silence checks, voice-level measurements, input preparation, crowd mixing, video encoding and
finished-video review-copy preparation executed. Vision, writing, TTS, storage, Ingest, render and
review responses were fixed synthetic successes with 100 ms delay per call.</p>
<p>The database was an in-memory query double with a 2 ms delay, not PostgreSQL.
Authentication used a synthetic owner; payment reconciliation was a counted no-op and all seeded jobs
were synthetic paid jobs. No live app authentication or payment settings changed.</p>
<p>The existing summary, list and single-job Express GET routes and real Zod response validation were
exercised by three in-process closed-loop HTTP clients, one request per 300 ms each (~10 requests/sec total).
Latency includes HTTP and JSON body parsing, but not client timer-scheduling delay. Event-loop delay is retained
separately. This does not measure maximum API RPS, internet/proxy latency, login, upload or checkout.</p>
<h2>Safety bounds and pass criteria</h2>
<p>At most ${maximumConcurrentJobs} simultaneous jobs and ${jobsPerScenario} queued synthetic jobs per scenario.
${scenarioDeadline} scenario deadline with 10-second kill grace; ${runDeadline} whole-run deadline.
An independent parent sampled Node and descendant FFmpeg/FFprobe RSS every 200 ms;
a sample above 2 GiB stopped the child. Load was not increased after any failed scenario.
RSS is a sampled sum, can overcount shared pages, and may miss short-lived peaks.</p>
<p>Pass required: all ${jobsPerScenario} completed exactly once, no failed jobs or error logs, all API requests and
response schemas successful, requested concurrency reached, API p95 below 250 ms, and no time or
memory guard. The 2 GiB/250 ms thresholds are conservative test guardrails, not measured machine
exhaustion or a customer-facing service guarantee.</p>`;
const html = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Star Player Studio — isolated capacity report</title>
<style>
body{margin:0;background:#f5f7fa;color:#17202d;font:16px/1.6 system-ui,sans-serif}
main{max-width:1100px;margin:32px auto;padding:32px;background:white;border:1px solid #dce2e9}
h1{font-size:30px;line-height:1.2}h2{margin-top:32px;font-size:22px}
.notice{border-left:4px solid #2362a3;background:#edf5ff;padding:16px}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{padding:10px;border-bottom:1px solid #dce2e9;text-align:right}th:first-child,td:first-child{text-align:left}
.scroll{overflow:auto}code{overflow-wrap:anywhere;font-size:13px}dt{font-weight:650}dd{margin:0 0 10px}
@media(max-width:700px){main{margin:0;padding:18px}h1{font-size:25px}}
</style><main>
<p>Star Player Studio · ${escape(m.recordedAt)} · Report for approval</p>
<h1>Isolated concurrent-clip capacity</h1>
<div class="notice"><strong>${recommendationTitle}</strong>
<p>No live worker settings or product behavior were changed. ${recommendationNotice}
This is a local-compute capacity result, not proof of end-to-end paid-order capacity.</p></div>
<p>${totalJobs} synthetic jobs were recorded completed across ${results.length} scenarios.
${totalApi.toLocaleString("en-GB")} API responses were sampled, with ${totalErrors} errors.
${failures.length ? `${failures.length} scenario(s) failed a stated threshold; the matrix stopped rather than increasing load. A killed child may not have written its final job/API counts; missing counts are not zero completions.` : "Every planned scenario passed the stated test criteria."}</p>
<h2>Measured results</h2>
<p>Drain in seconds; throughput in synthetic clips per minute; API latencies in milliseconds; sampled RSS in MiB.
“Level / repeat” is the test-only concurrency, not a live configuration change.</p>
<div class="scroll"><table><thead><tr><th>Level / repeat</th><th>Completed</th><th>Drain s</th>
<th>Clips/min</th><th>API p95</th><th>API p99</th><th>Tree RSS</th><th>Node RSS</th><th>Outcome</th>
</tr></thead><tbody>${rows}</tbody></table></div>
<h2>Operating recommendation and uncertainty</h2>
${comparison}${upperBoundComparison}
<p>${recommendationDetail}</p>
<p>The supplied single sandbox journey took about 162 seconds. With no contention, simply dividing
three slots by that time gives about 66.7 clips/hour. <strong>That is arithmetic, not a measured
concurrent order rate, intake limit or delivery promise.</strong> Provider queues, quotas, retry behavior
and real scripts can make it lower. There is no verified end-to-end orders/hour guarantee from this test.</p>
<p>${upperBound
  ? "For clips matching these synthetic upper-bound inputs, one simultaneous job is the proposed conservative ceiling for approval on the tested allocation. The previous three-slot result applies to the smaller 720p/three-line workload only. This test did not change the live worker setting."
  : "For an initial rollout, do not increase the current three-slot setting, worker count or server replicas based on this result."}
Treat sustained arrivals close to the unknown real completion rate as overload: queues will grow.
Before claiming a paid-order intake rate or promising turnaround, separately verify provider account
quotas and real database behavior, then agree a queue-wait and arrival-rate policy. Those actions and
any tuning need approval; none is implemented here.</p>
<p>Not covered: ${upperBound ? "real handset media and device-specific codec/rotation quirks, inputs beyond the sampled profiles, and scripts outside the tested 24-line case" : "4K/maximum-size phone media, variable/rotated/HEVC sources, unusually long scripts"},
timing rewrites, provider 429s/outages/retries, network transfer times, database locks/pools,
multiple replicas, restart/recovery, long-running memory retention, or final commentary quality.
Short repeated bursts and zero observed failures do not prove 24-hour stability or a rare-failure service target.</p>
<p>The real app's SDK clients, auth middleware and database pools are absent from the test bundle;
its Node baseline RSS is not a measurement of the complete production server.
${upperBound
  ? "The previous three-slot recommendation is provisional only for its smaller workload. The one-slot upper-bound recommendation is limited to these generated media and script settings; real phones and production provider/database behavior remain unqualified."
  : "The three-slot recommendation is provisional for comparable workloads, not certification for all accepted uploads. Larger or more complex inputs remain unqualified."}</p>
${method}
<h2>Tested machine and settings</h2><dl>
<dt>Allocation</dt><dd>${escape(m.cpuModel)}; ${m.availableParallelism} available CPUs;
cgroup CPU quota ${escape(m.cgroupCpuMax)}; memory limit ${escape(m.cgroupMemoryMax)} bytes (${num(memoryLimitGiB, 2)} GiB).</dd>
<dt>Runtime</dt><dd>${escape(m.platform)} ${escape(m.release)}, ${escape(m.architecture)};
Node ${escape(m.node)}; ${escape(m.ffmpeg)}.</dd>
<dt>Other memory at start</dt><dd>Cgroup usage ${num(Number(m.cgroupMemoryCurrentAtStart) / 1024 ** 3, 2)} GiB,
including other workspace processes and page cache. The workspace was not an exclusive production VM.</dd>
<dt>Worker settings</dt><dd>Default 3, varied in isolated child environments only;
poll 2,500 ms; lease 120,000 ms; heartbeat 25,000 ms; attempt deadline 45 minutes.
Premium mode and final listen enabled. Actual FFmpeg arguments and crowd mix unchanged.</dd>
<dt>Isolation</dt><dd>${escape(m.isolation)}. Unsupported adapter operations fail explicitly.</dd>
<dt>Production pipeline fingerprint</dt><dd><code>${escape(m.pipelineSha256)}</code> (SHA-256).</dd>
</dl>
<h2>Reproduction and evidence</h2>
<p>Run <code>pnpm --filter @workspace/api-server run capacity</code> from the workspace root.
The smoke option <code>--smoke</code> is only a wiring check. See
<code>artifacts/api-server/test/capacity/README.md</code> for precise boundaries and caveats.</p>
<p>Raw evidence directory: <code>${escape(path.relative(path.resolve(import.meta.dirname, "../../../.."), path.dirname(input)))}</code>.
Contains per-scenario queue timelines, per-job wait/service/completion timings, per-request timings
and status, per-endpoint percentiles, event-loop delay, memory samples, machine record and bundle inputs.
Generated media/scratch are deleted; test source and the written report are separate from the ignored raw output.</p>
<details><summary>Machine-readable summary embedded in this report</summary>
<pre style="white-space:pre-wrap;font-size:12px">${escape(JSON.stringify(report, null, 2))}</pre></details>
</main></html>`;
const output = path.join(path.dirname(input), "capacity-report.html");
await writeFile(output, html);
console.log(output);
