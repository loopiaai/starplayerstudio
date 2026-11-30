# Offline worker capacity test

Run from the workspace root:

```sh
pnpm --filter @workspace/api-server run capacity --smoke
pnpm --filter @workspace/api-server run capacity
pnpm --filter @workspace/api-server run capacity --upper-bound
node --test artifacts/api-server/test/capacity/offline-state.test.mjs
node artifacts/api-server/test/capacity/report.mjs generated-artifacts/capacity/<timestamp>/summary.json
```

No credentials, database URL, deployment access or paid providers are needed.
The smoke run checks the wiring, not capacity. The standard matrix uses concurrency
**1, 2, 3, 4, 6**, **12 jobs per scenario**, **two repetitions** (120 jobs).
The separate `--upper-bound` matrix uses concurrency **1, 2 and 3**, **3 jobs
per scenario**, **two repetitions**. Three queued jobs are enough to reach and
observe three simultaneous worker slots, while keeping the most expensive
4K-plus-dense-script workload bounded. Every upper-bound scenario alternates two
locally generated 30-second 3840×2160 fixtures: near-100-MiB H.264 and HEVC
with rotation metadata and variable frame timestamps. Each synthetic job uses
24 commentary lines, the production schema maximum. Fixture bytes, dimensions,
duration, codec, rates and rotation metadata are retained and checked against
the current upload bounds and production `probeVideo` function. This is a
bounded local-compute probe, not a phone-compatibility guarantee or a test of
all devices, file encoders or accepted upload paths.
The runnable files are intentionally outside `src/` and the production entry.

## What executes

- The real `startCommentaryWorker`, poll/slot-filling logic, SQL claim call,
  supervisor, lease heartbeat, fenced updates, stage transitions and job cleanup
  in `src/lib/commentaryPipeline.ts`. Neither its source nor its settings change.
- The actual premium line-by-line performance, placement, word-alignment handling,
  audio probes, silence/level measurements and crowd-cue calculation.
- Real FFmpeg input preparation, the existing narration/crowd mix and encode,
  and finished-video review-copy preparation. Production media-tool arguments
  and asset choices remain unchanged.
- Actual Express summary, list and individual-job GET routes from
  `src/routes/commentary.ts`, including their real Zod response validation.
  This is a private, ephemeral loopback test listener, not an app workflow.

## What is synthetic

- A fresh child per scenario gets only PATH, locale, mode flags, fixture paths
  and test settings. No inherited secrets, database or connector environment.
- Database operations use a narrow in-memory query double with 2 ms async delay.
  Actual SQL is submitted to that double; PostgreSQL execution plans, pool
  saturation, locking across instances and durability are **not** exercised.
  Unsupported query operations fail rather than silently succeeding.
- Standard scenarios use generated 30-second 1280×720, 25 fps moving
  test-pattern video. Upper-bound scenarios use generated 4K H.264/HEVC
  patterns, with the latter carrying rotation metadata and nonuniform frame
  timestamps. The standard run uses 1.5-second tone clips; upper-bound runs
  use 0.75-second tones so 24 short synthetic lines fit the 30-second clip.
  These are not spoken commentary, real phone media, or a quality/listening
  approval.
- Vision, writer, TTS, storage, Ingest, render and final-review responses wait a
  fixed 100 ms per call. The actual local preparation/performance/mixing code
  runs around these doubles. Names and script are synthetic and deterministic.
- Authentication is a synthetic owner. Payment reconciliation is counted but
  is a no-op; seeded jobs are already marked paid. Checkout is forbidden.
- Real AI SDKs are replaced with throwing doubles; live DB, payment, auth,
  storage and connector SDKs are excluded from the bundle. Loopback-only socket
  and fetch guards add a second check. This isn't an OS network sandbox.
  Consequently, Node's baseline RSS does not represent the complete production
  server with all of its clients, caches and connection pools.

## Bounds and measurements

- Standard scenarios get 180 seconds plus a 10-second kill grace; upper-bound
  scenarios get 900 seconds plus a 10-second kill grace. The whole-run budget
  is 25 minutes standard or 45 minutes upper-bound. A sampled process-tree RSS
  above 2 GiB kills the scenario; the matrix never increases load after any
  failed stage.
- An independent parent samples Node **and descendant FFmpeg/FFprobe RSS** every
  200 ms; this is a sampled sum, can double-count shared pages and can miss
  short peaks. It is not just V8 heap, cgroup memory, or a hard memory limit.
- Queue drain includes initial 2.5-second poll and later polling gaps. Per-job
  queue wait, processing time, completion time, claims and stage outcomes are
  retained. Throughput is completed jobs divided by total drain time.
- Three in-process closed-loop HTTP clients request summary, list and job detail
  every 300 ms each (~10 requests/sec total). Response body parsing is included;
  latency excludes client timer scheduling delay. Event-loop p95/max are
  recorded alongside it. This is **not** a maximum-RPS benchmark, an independent
  external load generator, internet latency, authentication or upload benchmark.
- Passing requires all jobs completed exactly once, no failed jobs, no error
  logs, successful real API response validation, requested concurrency reached,
  API p95 <250 ms, and no timeout/resource guard.
  A failed threshold stops escalation and makes the command exit nonzero;
  `summary.json` is still written so the measured boundary can be reported.
  A guarded stop is not a claim that the machine exhausted its full allocation.
- Inspect per-endpoint p50/p95/p99/max, error count, queue timeline, per-job
  timings and memory samples, not only the final PASS label.

The output is under ignored `generated-artifacts/capacity/<timestamp>/`.
Media and scenario scratch are removed at the end of the matrix; JSON timing
evidence, machine details, bundle input inventory and generated bundle remain.
The final command above generates a self-contained, downloadable HTML report
with its machine-readable summary embedded; it refuses smoke-only results.
Interrupts kill the active scenario's process group. An interrupted run can
leave ignored scratch in its output directory for diagnosis; delete that
specific directory when it is no longer needed.

## Disposable PostgreSQL contention check

Run the separate database-backed check from the workspace root:

```sh
pnpm --filter @workspace/api-server run capacity:postgres
```

It starts a temporary local PostgreSQL cluster, creates one randomly named
schema with only seven synthetic paid jobs, then stops and removes the cluster
in `finally` cleanup. It does not use the inherited `DATABASE_URL`, any
configured application database, or customer rows. A single Node process runs
the actual pipeline claim query, lease recovery, heartbeat and fenced update
functions alongside the real job summary, list and detail routes. AI, storage,
rendering and payment providers are stubbed; media/AI processing itself is
intentionally bypassed by a short synthetic job callback.

The check adds a 12 ms PostgreSQL update trigger delay, fills the app's
three-connection pool for 120 ms, locks the oldest queued row to verify
`SKIP LOCKED`, and makes concurrent summary/list/detail requests while the
queue drains. Its JSON report records duplicate claims, recovery and attempt
counts, queue drain, per-route API latency, request errors, heartbeat checks
and cleanup status under ignored `generated-artifacts/postgres-contention/`.
These timings describe this bounded local database scenario only; they are
not production-capacity or end-to-end media-processing measurements.

## Interpreting results

Use the report in `docs/reports/` for the measured run and proposed operating
limit. Stub throughput is a local-compute result, **never** an orders-per-hour
promise. Fixed provider delays remove real provider latency, rate limits,
retries, quotas, outages and financial cost. A 2m42s single sandbox journey
does not establish concurrent end-to-end service time.

No worker settings, payment rules, commentary architecture, prompts, crowd
mix or dashboard are changed by this test. Any tuning needs separate approval.
