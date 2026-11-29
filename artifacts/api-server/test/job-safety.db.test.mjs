// Database-backed safety checks for worker fencing, the pre-payment football
// check and scratch cleanup. Uses the development database with throwaway
// rows; no paid provider is called.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const requireFromServer = createRequire(path.resolve(import.meta.dirname, "../package.json"));

// Build inside the package so external npm dependencies resolve; workspace
// packages are bundled from source so db and the code share one pool.
const cacheDir = path.resolve(import.meta.dirname, "../node_modules/.cache");
await mkdir(cacheDir, { recursive: true });
const temp = await mkdtemp(path.join(cacheDir, "job-safety-"));
const externalNpm = {
  name: "external-npm",
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith("@workspace/") || args.path.startsWith("node:")) {
        return args.path.startsWith("node:") ? { path: args.path, external: true } : undefined;
      }
      try {
        requireFromServer.resolve(args.path);
        return { path: args.path, external: true };
      } catch {
        return undefined; // a workspace package's own dependency: bundle it
      }
    });
  },
};
await build({
  entryPoints: {
    commentaryPipeline: path.resolve(import.meta.dirname, "../src/lib/commentaryPipeline.ts"),
    footballPrecheck: path.resolve(import.meta.dirname, "../src/lib/footballPrecheck.ts"),
    db: path.resolve(import.meta.dirname, "dbEntry.ts"),
  },
  outdir: temp, bundle: true, splitting: true, platform: "node", format: "esm",
  plugins: [externalNpm], logLevel: "error",
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
const load = (name) => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { updateClaimedJob, sweepScratchFiles, superviseAttempt, jobsWindingDown } = await load("commentaryPipeline");
const { ensureFootballPrecheck } = await load("footballPrecheck");
const { pool } = await load("db");

const ownerId = `test-${randomUUID()}`;
const uploadId = randomUUID();
const jobId = randomUUID();

before(async () => {
  await pool.query("INSERT INTO users (id) VALUES ($1)", [ownerId]);
  await pool.query(
    `INSERT INTO commentary_uploads (id, owner_id, file_name, mime_type, size_bytes, source_object_path, duration_seconds, width, height, frame_rate)
     VALUES ($1, $2, 'clip.mp4', 'video/mp4', 10, '/objects/test/none', 12, 640, 360, 30)`,
    [uploadId, ownerId],
  );
  await pool.query(
    `INSERT INTO commentary_jobs (id, owner_id, upload_id, personality, voice_id, voice_name, status, stage, processing_attempts, paid_at, team_name, focus_mode)
     VALUES ($1, $2, $3, 'epic', 'v', 'Voice', 'processing', 'analysis', 1, NOW(), 'Rangers', 'team')`,
    [jobId, ownerId, uploadId],
  );
});

after(async () => {
  await pool.query("DELETE FROM users WHERE id = $1", [ownerId]);
  await rm(temp, { recursive: true, force: true });
  await pool.end();
});

test("a stale worker cannot write once the job is re-claimed", async () => {
  await updateClaimedJob({ jobId, attempt: 1 }, { progress: 20 });
  // A later retry claims the job as attempt 2.
  await pool.query("UPDATE commentary_jobs SET processing_attempts = 2 WHERE id = $1", [jobId]);
  await assert.rejects(updateClaimedJob({ jobId, attempt: 1 }, { progress: 99, status: "completed" }), /JOB_SUPERSEDED/);
  const { rows } = await pool.query("SELECT progress, status FROM commentary_jobs WHERE id = $1", [jobId]);
  assert.equal(rows[0].progress, 20);
  assert.equal(rows[0].status, "processing");
  await updateClaimedJob({ jobId, attempt: 2 }, { progress: 30 });
});

test("a worker cannot overwrite a job that already failed or was retried", async () => {
  await pool.query("UPDATE commentary_jobs SET status = 'failed' WHERE id = $1", [jobId]);
  await assert.rejects(updateClaimedJob({ jobId, attempt: 2 }, { status: "completed" }), /JOB_SUPERSEDED/);
  await assert.rejects(updateClaimedJob({ jobId: randomUUID(), attempt: 1 }, { progress: 1 }), /JOB_DELETED/);
});

test("the retry update is conditional: only one of two concurrent retries wins", async () => {
  const retrySql = `UPDATE commentary_jobs SET status = 'queued', error_message = NULL
    WHERE id = $1 AND owner_id = $2 AND status = 'failed' AND paid_at IS NOT NULL AND processing_attempts < 3
    RETURNING id`;
  const [a, b] = await Promise.all([pool.query(retrySql, [jobId, ownerId]), pool.query(retrySql, [jobId, ownerId])]);
  assert.equal(a.rowCount + b.rowCount, 1);
});

test("the football check runs once, is stored, and failures are not cached", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "precheck-root-"));
  let runs = 0;
  // The source download fails (no such object) -> service-unavailable, not "no football".
  await assert.rejects(ensureFootballPrecheck(uploadId, { root, run: async () => { runs += 1; return null; } }),
    (error) => error.name === "PrecheckUnavailableError");
  let { rows } = await pool.query("SELECT football_check FROM commentary_uploads WHERE id = $1", [uploadId]);
  assert.equal(rows[0].football_check, null, "a failed check must not be stored as a verdict");

  const verdict = { passed: false, reason: "A screen recording", events: [], model: "m", checkedAt: new Date().toISOString() };
  await pool.query("UPDATE commentary_uploads SET football_check = $2 WHERE id = $1", [uploadId, JSON.stringify(verdict)]);
  const [first, second] = await Promise.all([
    ensureFootballPrecheck(uploadId, { root, run: async () => { runs += 1; throw new Error("should reuse stored"); } }),
    ensureFootballPrecheck(uploadId, { root, run: async () => { runs += 1; throw new Error("should reuse stored"); } }),
  ]);
  assert.equal(first.passed, false);
  assert.equal(second.reason, "A screen recording");
  assert.equal(runs, 0);
  ({ rows } = await pool.query("SELECT 1 FROM commentary_uploads WHERE id = $1", [uploadId]));
  assert.equal(rows.length, 1);
  await rm(root, { recursive: true, force: true });
});

test("scratch sweep removes stale files and finished work folders only", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sweep-root-"));
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await mkdir(path.join(root, "renders"), { recursive: true });
  await mkdir(path.join(root, "upload-checks"), { recursive: true });
  await writeFile(path.join(root, "renders", "stale.mp4"), "x");
  await utimes(path.join(root, "renders", "stale.mp4"), old, old);
  await writeFile(path.join(root, "upload-checks", "fresh.mp4"), "x");
  const deletedJobDir = path.join(root, "work", randomUUID());
  const queuedJobDir = path.join(root, "work", jobId);
  await mkdir(deletedJobDir, { recursive: true });
  await mkdir(queuedJobDir, { recursive: true });
  await utimes(queuedJobDir, old, old);
  await pool.query("UPDATE commentary_jobs SET status = 'queued' WHERE id = $1", [jobId]);

  await sweepScratchFiles(root);
  await assert.rejects(stat(path.join(root, "renders", "stale.mp4")));
  await stat(path.join(root, "upload-checks", "fresh.mp4"));
  await assert.rejects(stat(deletedJobDir));
  await stat(queuedJobDir); // queued jobs keep their resume cache
  await rm(root, { recursive: true, force: true });
});

test("a hung attempt is cancelled at the deadline and its failure is recorded once", async () => {
  let sawAbort = false;
  const failures = [];
  const started = Date.now();
  await superviseAttempt({ jobId: randomUUID(), attempt: 1 }, {
    deadlineMs: 50, graceMs: 200, heartbeatMs: 10, recordFailureMs: 100,
    run: (_claim, signal) => new Promise((resolve) => {
      // A cooperative attempt stops at its next checkpoint after the abort.
      signal.addEventListener("abort", () => { sawAbort = true; setTimeout(resolve, 20); });
    }),
    onFailure: async (_claim, error) => { failures.push(error.message); },
  });
  assert.equal(sawAbort, true);
  assert.deepEqual(failures, ["JOB_ATTEMPT_DEADLINE"]);
  assert(Date.now() - started < 1_000);
});

test("a never-ending attempt and a hanging failure write cannot block the queue", async () => {
  const started = Date.now();
  await superviseAttempt({ jobId: randomUUID(), attempt: 1 }, {
    deadlineMs: 40, graceMs: 60, heartbeatMs: 10, recordFailureMs: 50,
    run: () => new Promise(() => {}),
    onFailure: () => new Promise(() => {}),
  });
  assert(Date.now() - started < 1_000, "the supervisor returns so the queue is released");
});

test("an attempt that fails normally records exactly its own error", async () => {
  const failures = [];
  await superviseAttempt({ jobId: randomUUID(), attempt: 1 }, {
    run: async () => { throw new Error("ELEVENLABS_HTTP_401"); },
    onFailure: async (_claim, error) => { failures.push(error.message); },
  });
  assert.deepEqual(failures, ["ELEVENLABS_HTTP_401"]);
});

test("a job whose timed-out attempt is still running is not handed to a new attempt", async () => {
  const stuckJob = randomUUID();
  let finish;
  const work = new Promise((resolve) => { finish = resolve; });
  await superviseAttempt({ jobId: stuckJob, attempt: 1 }, {
    deadlineMs: 20, graceMs: 20, heartbeatMs: 10, recordFailureMs: 50,
    run: () => work, // ignores cancellation entirely
    onFailure: async () => {},
  });
  assert(jobsWindingDown().includes(stuckJob), "excluded from the claim query while old work runs");
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert(!jobsWindingDown().includes(stuckJob), "claimable again once the old work has stopped");
});
