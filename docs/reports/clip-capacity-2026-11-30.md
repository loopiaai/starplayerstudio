# Concurrent clip capacity — 30 November 2026

## Finding for approval

**Proposed initial operating ceiling: retain the existing three concurrent
processing slots in one API worker process, on at least the tested
4-vCPU / 8-GiB allocation with comparable workloads and contention.**

This is a provisional local-compute ceiling, **not** an end-to-end paid-order
capacity certification. It does not qualify every accepted upload. No worker
settings, payment rules, commentary architecture, prompts, crowd mix or
dashboard were changed.

Both three-slot runs passed. Four slots improved mean synthetic throughput
by only **3.5%**, while increasing peak sampled process-tree memory by
**23.7%**. The throughput difference is within the observed run-to-run spread;
it does not establish a reliable improvement. Six slots crossed the deliberately
conservative **2 GiB test RSS guard**, which stopped the child process and
prevented further escalation. This is **not** an 8-GiB-machine exhaustion test.

## Measured results

Each completed scenario drained 12 synthetic queued jobs. Times include the
initial 2.5-second worker poll and later poll gaps.

| Concurrent slots | Repeat | Completed | Queue drain, s | Synthetic clips/min | API p95, ms | API p99, ms | Peak tree RSS, MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 12/12 | 124.5 | 5.78 | 11.1 | 34.9 | 583 |
| 1 | 2 | 12/12 | 122.0 | 5.90 | 10.1 | 17.1 | 570 |
| 2 | 1 | 12/12 | 103.3 | 6.97 | 15.3 | 39.2 | 949 |
| 2 | 2 | 12/12 | 100.3 | 7.18 | 19.7 | 51.1 | 938 |
| 3 | 1 | 12/12 | 94.2 | 7.64 | 24.4 | 93.7 | 1,405 |
| 3 | 2 | 12/12 | 86.4 | 8.33 | 17.0 | 65.7 | 1,339 |
| 4 | 1 | 12/12 | 86.5 | 8.32 | 42.9 | 174.1 | 1,739 |
| 4 | 2 | 12/12 | 87.6 | 8.22 | 31.9 | 86.0 | 1,732 |
| 6 | 1 | Not captured | Not drained | Not captured | Not captured | Not captured | 2,054 — guard stopped |

- **96 completed clips**, exactly one claim each, no retries, failed jobs or
  pipeline error logs in the eight completed scenarios.
- **8,021 successful API responses**, with real response-schema validation and
  no request errors in those completed scenarios.
- At three slots, maximum per-job queue wait was **70.24 s** and maximum
  enqueue-to-completion time **94.14 s**; processing time ranged **16.33–23.90 s**.
  The queue reached zero queued/processing jobs in both repetitions.
- API tails were not uniformly low: the three-slot first run reached a
  **327.5 ms maximum** request latency despite its 24.4 ms p95. The largest
  completed-scenario request was **414.4 ms** at four slots.
- Sampled peak Node-only RSS across completed runs was about **176 MiB**.
  Tree RSS includes Node **and** its FFmpeg/FFprobe descendants.
- The six-slot child was killed at a **2,153,897,984-byte** RSS sample
  (2,054.1 MiB). The second six-slot repetition was intentionally not run.
  Its final job/API counters were not written before the kill: **unknown does
  not mean zero**. Only independent parent memory samples and termination
  evidence are available for that probe.
- The full command exited **1 by design** when a test threshold was exceeded;
  it retained the summary and stopped increasing load. This is a recorded
  capacity boundary, not a successful qualification of six-slot operation.

## Machine and settings

- Linux `6.18.65`, x64; Intel Xeon Platinum 8581C at 2.30 GHz.
- Four available CPUs; cgroup `cpu.max = 400000 100000` (four CPU equivalents).
- Cgroup `memory.max = 8589934592` bytes (8 GiB).
- Cgroup memory at test start: `2466226176` bytes, including other workspace
  processes and page cache. This was not an otherwise-exclusive production VM.
- Node `v24.22.3`; FFmpeg `7.1.1`.
- Premium mode, final-listen path on; poll 2,500 ms; lease 120,000 ms;
  heartbeat 25,000 ms; attempt deadline 45 minutes.
- Concurrency varied **only in disposable child environments**: 1, 2, 3, 4, 6.
- Source `commentaryPipeline.ts` SHA-256:
  `55c02ad6a5d197b300ca2ee0f77c7bd8afefc8b96db69696d0dca9d48a6cf00e`.

## Method and isolation

The harness runs the real worker, slot filling, submitted claim SQL, supervisor,
fenced writes and pipeline transitions. It also runs actual premium
line-by-line performance/placement, duration and silence/level probes,
watchable-input preparation, the existing crowd/narration mix and video encode,
and finished-video review-copy preparation. Production media arguments and
crowd assets are unchanged.

All media is locally generated: a moving 30-second 1280×720, 25-fps H.264
test pattern with original audio and three synthetic 1.5-second voice tones.
This is not a speech-quality test. Vision, script, TTS, storage, Ingest, render
and final-review responses are synthetic successes with fixed 100 ms delays.
There are no external provider requests or charges.

Database operations use a narrow in-memory query double with 2 ms async delay.
Actual SQL is submitted to the double, but real PostgreSQL queries, locks,
durability and pool contention are not tested. Authentication is a synthetic
owner, payment reconciliation is a counted no-op, and seeded jobs are synthetic
paid jobs. Real provider/DB/auth/payment SDKs are excluded; unexpected provider
or SQL paths throw. Child environments contain no inherited credentials.
Socket/fetch guards restrict requests to loopback test traffic.

Actual existing summary, list and job-detail GET routes, serialization and Zod
schemas are exercised at approximately ten requests/second total. Three
in-process closed-loop clients issue one request per 300 ms each. Latency
includes HTTP and JSON parsing, but excludes client timer-scheduling delay.
Per-endpoint percentiles and event-loop delay are retained. This does not
measure maximum API RPS, real authentication, internet/proxy latency, upload,
checkout or the complete production app's baseline RSS.

Bounds: maximum six active synthetic jobs; 12 queued jobs per scenario;
180 seconds per scenario plus a 10-second kill grace; 25 minutes total.
Independent parent process-tree RSS sampling is nominally every 200 ms, with
a 2 GiB stop threshold. RSS sums can double-count shared pages and miss brief
peaks; the threshold is not a hard memory allocation. The current harness also
kills its active process group on interruption.

Passing requires all jobs complete once, no errors or failed jobs, requested
concurrency reached, successful API validation, API p95 below 250 ms and no
time/memory guard. These are test guardrails, not customer service targets.

## What the initial limit does not promise

The supplied single sandbox journey took about **162 seconds**. Three slots
divided by that single observation gives **66.7 clips/hour arithmetically**,
but that is **not a measured concurrent order rate, safe intake limit or
turnaround promise**. Provider account quotas, network waits, retries and
database contention were intentionally absent here.

Keep three as a provisional processing ceiling for comparable workloads.
Do not raise worker/server counts or advertise an orders/hour number from
this experiment. Sustained arrivals above real completion capacity will grow
the queue; an admission/queue-wait policy needs separate approval.

Unqualified: 4K/maximum-size, HEVC/variable-frame-rate/rotated phone media;
longer scripts and voice rewrites; rate limits/outages; real database contention;
restart/recovery; multiple server processes; long-running memory retention.
The real app's clients, caches and connection pools also add baseline memory.
Short bursts and zero observed errors do not prove a rare-failure target or
24-hour stability. No fixes or operational changes are applied by this report.

## Reproduction, checks and retained evidence

See [the capacity harness instructions](../../artifacts/api-server/test/capacity/README.md).

```sh
pnpm --filter @workspace/api-server run capacity --smoke
pnpm --filter @workspace/api-server run capacity
node --test artifacts/api-server/test/capacity/offline-state.test.mjs
node artifacts/api-server/test/capacity/report.mjs generated-artifacts/capacity/<timestamp>/summary.json
```

The measured full run is under
`generated-artifacts/capacity/2026-11-30T15-46-01-446Z/`. It retains machine
settings, the source fingerprint, bundle input inventory, per-job timing,
queue samples, per-request and per-endpoint timing, event-loop delay, separate
memory samples, termination evidence and `summary.json`. Media/scratch were
removed. Raw outputs are ignored by Git; the downloadable self-contained HTML
report embeds the full compact machine-readable summary for retention.

Verification: smoke wiring passed; four offline-adapter tests passed; API
TypeScript check passed; script syntax checks passed. The report generator
rejects smoke-only results so a wiring run cannot be presented as capacity
qualification. No live app code or settings changed.
