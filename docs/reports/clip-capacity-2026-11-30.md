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

The initial 720p run did not qualify 4K/maximum-size, HEVC/variable-frame-rate/
rotated phone media or dense scripts; see the upper-bound addendum below for
synthetic samples. Real handset media, voice rewrites, rate limits/outages,
database contention, restart/recovery, multiple processes and long-running
memory retention remain unqualified.
The real app's clients, caches and connection pools also add baseline memory.
Short bursts and zero observed errors do not prove a rare-failure target or
24-hour stability. No fixes or operational changes are applied by this report.

## Addendum: upper-bound synthetic workload

### Finding for approval

**For the tested 4-vCPU / 8-GiB machine, propose a temporary ceiling of one
simultaneous job for the combined maximum-input and 24-line synthetic workload.**
Both one-slot repetitions completed all three jobs. The two-slot probe crossed
the harness's 2-GiB process-tree RSS guard at **2,056 MiB**; the test stopped
before trying three slots. This is a conservative test boundary, **not proof
that the full 8-GiB machine is exhausted**. No worker setting or production
behavior was changed; approval is required before applying this proposed
maximum-input ceiling. The original three-slot recommendation applies only to
its smaller 720p/three-line test workload.

### Inputs and acceptance

Two locally generated 30-second, 3840×2160 video patterns were alternated in
each scenario. The H.264 MP4 was **104,166,977 bytes**, 99.34% of the current
104,857,600-byte cap, at 30 fps. The HEVC MOV was **30,208,131 bytes** and had
90-degree display rotation metadata. Its packet timestamps varied from
**33.333 to 66.667 ms** (four distinct positive intervals). Both had audio,
passed the production `probeVideo` function, and were within current duration
and dimension limits. The current upload route permits MP4/MOV containers with
matching MIME types and does not apply a codec, rotation or frame-rate deny
rule. These generated patterns are not real handset footage or device
compatibility certification.

Each job used 24 short synthetic script lines, the current schema maximum,
with 0.75-second synthetic tone files so the lines fit. This is not spoken
commentary and is not an audio-quality or timing review.

### Measurements and comparison

| Concurrency / repeat | Completed | Queue drain | Synthetic clips/min | API p95 | API p99 | Peak process-tree RSS | Outcome |
|---:|---:|---:|---:|---:|---:|---:|---|
| 1 / 1 | 3/3 | 157.5 s | 1.14 | 12.4 ms | 41.1 ms | 1,931 MiB | Pass |
| 1 / 2 | 3/3 | 151.6 s | 1.19 | 10.9 ms | 28.7 ms | 1,920 MiB | Pass |
| 2 / 1 | Not captured | Not captured | Not captured | Not captured | Not captured | 2,056 MiB | 2-GiB guard |
| 3 / — | Not run | — | — | — | — | — | Stopped after guard |

At one slot, the mean batch drain was **154.5 seconds for three jobs**; six
jobs completed across the two repetitions with no pipeline errors. The two-slot
probe's job/API counters were not captured before the guard; they are unknown,
not zero. Sampled process-tree RSS includes Node and FFmpeg/FFprobe descendants
at 200-ms intervals; it may overcount shared pages and miss short peaks.

The earlier report's one-slot runs took **124.5/122.0 seconds** for **12**
720p jobs with three script lines, API p95 **11.1/10.1 ms**, and tree RSS
**583/570 MiB**. The new runs used only three jobs per scenario, 4K inputs and
24 lines. Drain time and throughput are therefore **not like-for-like**. API
p95 remained close to the earlier values, while one-slot tree RSS rose to
1,920–1,931 MiB. The two-slot guard result is the practical boundary under the
same conservative 2-GiB stop rule.

The earlier report used pipeline fingerprint
`55c02ad6a5d197b300ca2ee0f77c7bd8afefc8b96db69696d0dca9d48a6cf00e`; this
addendum used `3ccc7e6c644f4c20ce7c20c1a4f7722eef53cb982eade88f098307dfe9a3391d`.
The source versions differ, so the comparison is descriptive rather than a
controlled before/after test.

### Bounds and remaining uncertainty

The matrix planned concurrency 1, 2 and 3, three jobs per scenario, two
repetitions and a 900-second scenario deadline. Both one-slot runs passed; the
first two-slot run hit the 2-GiB guard, so escalation stopped and concurrency
three was not run. The 4-vCPU / 8-GiB cgroup started at 2,297,610,240 bytes of
usage, including other workspace processes and page cache. The worker's
production default remains three; no setting was changed.

Vision, script, speech, storage, Ingest, render and final-review responses used
the existing 100-ms doubles; the database used its 2-ms in-memory double.
These figures are local-compute evidence only, not a paid-order rate or
turnaround promise. Real provider quotas, network delays, PostgreSQL behavior,
multiple server processes, repeated long-running memory retention, real phone
encoders, and spoken audio were not tested. Keep this one-slot proposal limited
to the tested synthetic upper-bound combination and seek approval before any
operational change.

## Reproduction, checks and retained evidence

See [the capacity harness instructions](../../artifacts/api-server/test/capacity/README.md).

```sh
pnpm --filter @workspace/api-server run capacity --smoke
pnpm --filter @workspace/api-server run capacity
pnpm --filter @workspace/api-server run capacity --upper-bound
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

The upper-bound run and its retained evidence are under
`generated-artifacts/capacity/2026-11-30T17-12-58-191Z/`.

Verification: smoke wiring passed; five offline-adapter tests passed; API
TypeScript check and capacity-script syntax checks passed. The upper-bound run
completed both one-slot repetitions and stopped at the two-slot 2-GiB guard;
the three-slot probe was not run. The command exits nonzero by design when a
capacity threshold is crossed, and retains its summary. The report generator
rejects smoke-only results. No live app code or settings changed.
