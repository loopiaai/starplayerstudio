import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "@workspace/db";
import router from "../../src/routes/commentary.ts";
import {
  updateClaimedJob,
  postgresContentionInFlight,
  postgresContentionPoll,
  postgresContentionRecover,
} from "../../src/lib/commentaryPipeline.ts";

export { pool };

const duration = (samples, percentile) => {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(sorted.length * percentile) - 1].toFixed(2));
};

export async function runPostgresContentionScenario({ jobs, ownerId }) {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.WORKER_CONCURRENCY, "1");
  assert.equal(jobs.length, 7, "The scenario is intentionally bounded to seven synthetic jobs");

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const detailId = jobs[1].id;
  const latencies = { summary: [], list: [], detail: [] };
  const apiErrors = [];
  const claims = [];
  const heartbeatEvidence = [];

  const request = async (endpoint, route) => {
    const started = performance.now();
    try {
      const response = await fetch(`${origin}${route}`);
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 240)}`);
      }
      assert.equal(response.status, 200, `${endpoint} HTTP status`);
      if (endpoint === "summary") assert(Number.isInteger(body.totalJobs));
      if (endpoint === "list") assert(Array.isArray(body.jobs));
      if (endpoint === "detail") assert.equal(body.id, detailId);
      latencies[endpoint].push(performance.now() - started);
    } catch (error) {
      apiErrors.push({ endpoint, message: error instanceof Error ? error.message : String(error) });
    }
  };
  const readBurst = () => Promise.all([
    request("summary", "/api/commentary-jobs/summary"),
    request("list", "/api/commentary-jobs?limit=20"),
    request("detail", `/api/commentary-jobs/${detailId}`),
  ]);

  globalThis.__POSTGRES_CONTENTION_RUN__ = async (claim) => {
    claims.push({ id: claim.jobId, attempt: claim.attempt });
    const [before] = (await pool.query(
      "SELECT lease_expires_at FROM commentary_jobs WHERE id = $1",
      [claim.jobId],
    )).rows;
    assert(before?.lease_expires_at, "The claimed row must have a lease");
    const initialLease = new Date(before.lease_expires_at).getTime();
    await sleep(145);
    const [afterHeartbeat] = (await pool.query(
      "SELECT lease_expires_at FROM commentary_jobs WHERE id = $1",
      [claim.jobId],
    )).rows;
    const heartbeatLease = new Date(afterHeartbeat.lease_expires_at).getTime();
    heartbeatEvidence.push({ id: claim.jobId, extended: heartbeatLease > initialLease });
    assert(heartbeatLease > initialLease, "The real worker heartbeat must extend the lease");
    await updateClaimedJob(claim, {
      status: "completed",
      stage: "done",
      progress: 100,
      completedAt: new Date(),
    });
  };

  let readerTimer;
  try {
    await postgresContentionRecover();
    const recovered = (await pool.query(
      "SELECT id, status, processing_attempts, lease_expires_at FROM commentary_jobs WHERE id = $1",
      [jobs[6].id],
    )).rows[0];
    assert.equal(recovered.status, "queued", "An expired paid attempt is returned to the queue");
    assert.equal(recovered.processing_attempts, 1, "Recovery preserves its prior attempt count");
    assert.equal(recovered.lease_expires_at, null);
    await assert.rejects(
      updateClaimedJob({ jobId: jobs[6].id, attempt: 1 }, { status: "completed" }),
      /JOB_SUPERSEDED/,
      "A recovered attempt cannot write after its lease expires",
    );
    const afterStaleWrite = (await pool.query(
      "SELECT status, processing_attempts FROM commentary_jobs WHERE id = $1",
      [jobs[6].id],
    )).rows[0];
    assert.equal(afterStaleWrite.status, "queued");
    assert.equal(afterStaleWrite.processing_attempts, 1);

    // Hold every application connection briefly. Real route calls must queue,
    // then complete once connections return to the bounded test pool.
    const held = await Promise.all(Array.from({ length: 3 }, () => pool.connect()));
    const blockedReads = readBurst();
    await sleep(120);
    for (const client of held) client.release();
    await blockedReads;

    readerTimer = setInterval(() => { void readBurst(); }, 25);
    readerTimer.unref?.();

    // Hold the oldest queued row while the pipeline runs its own claim SQL.
    // FOR UPDATE SKIP LOCKED must pass it and claim the next eligible job.
    const lockClient = await pool.connect();
    await lockClient.query("BEGIN");
    await lockClient.query("SELECT id FROM commentary_jobs WHERE id = $1 FOR UPDATE", [jobs[0].id]);
    try {
      await postgresContentionPoll();
      for (let i = 0; i < 8 && await postgresContentionInFlight(); i++) await sleep(20);
      const firstClaim = claims[0];
      assert(firstClaim, "The real claim query should claim an unlocked synthetic job");
      assert.notEqual(firstClaim.id, jobs[0].id, "The real claim query must skip the locked row");
    } finally {
      await lockClient.query("ROLLBACK");
      lockClient.release();
    }

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      // Calls while the single worker slot is busy are safe no-ops; after it
      // clears, the next real PostgreSQL claim advances the queue.
      await postgresContentionPoll();
      if (claims.length >= jobs.length && await postgresContentionInFlight() === 0) break;
      await sleep(20);
    }
    assert.equal(await postgresContentionInFlight(), 0, "The worker attempt should settle");
    const state = (await pool.query(
      "SELECT id, status, processing_attempts FROM commentary_jobs WHERE owner_id = $1 ORDER BY created_at, id",
      [ownerId],
    )).rows;
    assert.equal(state.length, jobs.length);
    assert(state.every((row) => row.status === "completed"), "Every synthetic paid job must drain");
    assert(state.filter((row) => row.id !== jobs[6].id).every((row) => row.processing_attempts === 1));
    assert.equal(state.find((row) => row.id === jobs[6].id).processing_attempts, 2);
    assert.equal(claims.length, jobs.length, "Each job must be claimed exactly once");
    assert.equal(new Set(claims.map((claim) => claim.id)).size, jobs.length,
      "No duplicate claims are allowed");
    assert(heartbeatEvidence.every((item) => item.extended), "Heartbeats must extend all claimed leases");

    await readBurst();
    assert.equal(apiErrors.length, 0, "Concurrent summary/list/detail reads must all succeed");
    const summaries = Object.fromEntries(Object.entries(latencies).map(([endpoint, values]) => [
      endpoint,
      {
        count: values.length,
        p50Ms: duration(values, 0.5),
        p95Ms: duration(values, 0.95),
        maxMs: values.length ? Number(Math.max(...values).toFixed(2)) : null,
      },
    ]));
    return {
      result: "PASS",
      processCount: 1,
      syntheticJobs: jobs.length,
      duplicateClaims: claims.length - new Set(claims.map((claim) => claim.id)).size,
      claimCount: claims.length,
      recoveredJob: { id: jobs[6].id, statusAfterRecovery: "queued", finalAttempts: state.find((row) => row.id === jobs[6].id).processing_attempts },
      queueDrain: { finalStatus: "completed", completed: state.filter((row) => row.status === "completed").length },
      heartbeatExtensions: heartbeatEvidence.length,
      jobExecution: "Test callback exercises actual claim, supervisor, heartbeat, recovery, and fenced updates; media and AI work is intentionally bypassed.",
      api: { requests: Object.values(latencies).reduce((sum, values) => sum + values.length, 0), errors: apiErrors.length, errorsDetail: apiErrors, endpoints: summaries },
      controlledDelays: { poolConnections: 3, poolHoldMs: 120, updateTriggerSleepMs: 12 },
    };
  } finally {
    if (readerTimer) clearInterval(readerTimer);
    delete globalThis.__POSTGRES_CONTENTION_RUN__;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
