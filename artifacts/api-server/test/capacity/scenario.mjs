import assert from "node:assert/strict";
import express from "express";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import router from "../../src/routes/commentary.ts";
import { startCommentaryWorker, workerConcurrency, capacityInFlight } from "../../src/lib/commentaryPipeline.ts";
import { logger, seedJobs, settings, state } from "./offline-state.mjs";

// No real HTTP client is needed by any provider stub. Deny fetch and outbound
// socket connections as a second guard, allowing only this loopback API.
import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert(opts && typeof opts === "object" && opts.host === "127.0.0.1",
    "Capacity test blocked a non-loopback socket");
  return connect.apply(this, args);
};
const realFetch = globalThis.fetch;
let origin;
globalThis.fetch = (url, options) => {
  assert(origin && String(url).startsWith(origin + "/api/"), "Non-test fetch blocked");
  return realFetch(url, options);
};

function percentile(samples, p) {
  if (!samples.length) return null;
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];
}
const requests = [];
const app = express();
app.use((req, _res, next) => { req.log = logger; next(); });
app.use("/api", router);
app.use((error, _req, res, _next) => {
  state.errors.push(String(error.stack ?? error));
  res.status(500).json({ error: "capacity" });
});
const server = app.listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
origin = `http://127.0.0.1:${server.address().port}`;
assert.equal(workerConcurrency(), settings.concurrency);
seedJobs(settings.jobs);
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
const started = performance.now();
let done = false;
const queueSamples = [];
const sampler = setInterval(() => {
  queueSamples.push({
    elapsedMs: performance.now() - started,
    queued: state.jobs.filter(r => r.job.status === "queued").length,
    processing: state.jobs.filter(r => r.job.status === "processing").length,
    completed: state.completions.length, inFlight: capacityInFlight(),
  });
}, 200);
const paths = ["/commentary-jobs/summary", "/commentary-jobs?limit=20",
  `/commentary-jobs/${state.jobs[0].job.id}`];
async function requestLoop(endpoint) {
  while (!done) {
    const before = performance.now();
    let status = 0, error = null;
    try {
      const response = await fetch(origin + "/api" + endpoint, { signal: AbortSignal.timeout(5000) });
      status = response.status;
      const body = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(body));
      if (endpoint.includes("summary")) assert.equal(body.totalJobs, settings.jobs);
      else if (endpoint.includes("?")) assert.equal(body.jobs.length, settings.jobs);
      else assert.equal(body.id, state.jobs[0].job.id);
    } catch (err) { error = String(err); }
    requests.push({ endpoint, elapsedMs: performance.now() - started,
      latencyMs: performance.now() - before, status, error });
    await sleep(Math.max(0, settings.apiIntervalMs - (performance.now() - before)));
  }
}
const clients = paths.map(requestLoop);
startCommentaryWorker();
while (state.completions.length + state.failures.length < settings.jobs || capacityInFlight()) {
  assert(performance.now() - started < settings.timeoutMs, "Scenario queue failed to drain by deadline");
  await sleep(100);
}
const drainedAt = performance.now();
done = true;
await Promise.all(clients);
clearInterval(sampler);
loopDelay.disable();
server.closeAllConnections();
await new Promise(resolve => server.close(resolve));
const jobMetrics = state.jobs.map(({ job }) => {
  const claimed = state.claims.find(c => c.id === job.id);
  const completed = state.completions.find(c => c.id === job.id);
  return { id: job.id, status: job.status, attempts: job.processingAttempts,
    queueWaitMs: claimed ? claimed.at - started : null,
    serviceMs: completed && claimed ? completed.at - claimed.at : null,
    endToEndMs: completed ? completed.at - started : null };
});
const latencies = requests.map(r => r.latencyMs);
const perEndpoint = Object.fromEntries(paths.map(endpoint => {
  const subset = requests.filter(r => r.endpoint === endpoint);
  return [endpoint.replace(state.jobs[0].job.id, ":jobId"), {
    count: subset.length, errors: subset.filter(r => r.error).length,
    p50Ms: percentile(subset.map(r => r.latencyMs), .5),
    p95Ms: percentile(subset.map(r => r.latencyMs), .95),
    p99Ms: percentile(subset.map(r => r.latencyMs), .99),
    maxMs: Math.max(...subset.map(r => r.latencyMs)),
  }];
}));
const result = {
  settings, actualConcurrency: workerConcurrency(),
  drainMs: drainedAt - started,
  throughputPerMinute: state.completions.length * 60_000 / (drainedAt - started),
  completed: state.completions.length, failed: state.failures.length,
  activePeak: state.activePeak, claimCount: state.claims.length,
  uniqueClaims: new Set(state.claims.map(c => c.id)).size,
  queries: state.queries, paymentNoopCalls: state.payments, providerCalls: state.providerCalls,
  api: { count: requests.length, errors: requests.filter(r => r.error).length,
    p50Ms: percentile(latencies, .5), p95Ms: percentile(latencies, .95),
    p99Ms: percentile(latencies, .99), maxMs: Math.max(...latencies), perEndpoint },
  eventLoop: { p95Ms: loopDelay.percentile(95) / 1e6, maxMs: loopDelay.max / 1e6 },
  jobMetrics, queueSamples, requests, errors: state.errors,
};
await writeFile(process.env.CAPACITY_RESULT, JSON.stringify(result, null, 2));
assert.equal(state.completions.length, settings.jobs, "Every synthetic job must complete");
assert.equal(state.claims.length, settings.jobs, "No duplicate claims/retries");
assert.equal(result.api.errors, 0, "All API responses must pass real route validation");
assert.equal(state.errors.length, 0, "No pipeline errors may be hidden");
assert(state.activePeak <= settings.concurrency);
// Poll interval and payment timer intentionally unchanged; child process owns
// all timers and is terminated at scenario end, never a shared app process.
process.exit(0);
