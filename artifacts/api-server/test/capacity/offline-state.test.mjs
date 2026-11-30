import assert from "node:assert/strict";
import { test } from "node:test";

process.env.CAPACITY_SETTINGS = JSON.stringify({
  dbDelayMs: 0, providerDelayMs: 0, clipSeconds: 30, width: 1280, height: 720,
});
process.env.CAPACITY_FIXTURES = "/unused-synthetic-fixtures";
const { db, pool, state, seedJobs, commentaryJobsTable: jobs, and, eq, forbidden } =
  await import("./offline-state.mjs");

test("the offline claim double excludes jobs already claimed or winding down", async () => {
  seedJobs(3);
  const excluded = state.jobs[0].job.id;
  const claimSql = "FOR UPDATE SKIP LOCKED; RETURNING job.id";
  const results = await Promise.all([
    pool.query(claimSql, [3, [excluded]]),
    pool.query(claimSql, [3, [excluded]]),
    pool.query(claimSql, [3, [excluded]]),
  ]);
  assert.equal(results.flatMap(r => r.rows).length, 2);
  assert.equal(new Set(state.claims.map(c => c.id)).size, 2);
  assert.equal(state.jobs[0].job.status, "queued");
});

test("fenced updates cannot mutate a different attempt in the double", async () => {
  const row = state.jobs[1].job;
  const result = await db.update(jobs).set({ progress: 99 })
    .where(and(eq(jobs.id, row.id), eq(jobs.processingAttempts, 999))).returning();
  assert.deepEqual(result, []);
  assert.equal(row.progress, 5);
});

test("loaded rows are snapshots, not mutable aliases", async () => {
  const [loaded] = await db.select({ job: jobs }).from(jobs).innerJoin()
    .where(eq(jobs.id, state.jobs[0].job.id)).limit(1);
  loaded.job.status = "completed";
  assert.equal(state.jobs[0].job.status, "queued");
});

test("unexpected SQL and provider paths are rejected explicitly", async () => {
  await assert.rejects(pool.query("DELETE FROM commentary_jobs", []), /Only the real worker claim SQL/);
  assert.throws(forbidden, /Unstubbed capacity boundary/);
});
