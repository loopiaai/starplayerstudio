import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cacheDir = path.resolve(import.meta.dirname, "../node_modules/.cache");
await mkdir(cacheDir, { recursive: true });
const temp = await mkdtemp(path.join(cacheDir, "shotstack-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/lib/shotstack.ts")],
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "error",
});
const { requestShotstackWithRetry } = await import(pathToFileURL(path.join(temp, "shotstack.js")));
const noSleep = async () => {};

function stalledBody(signal) {
  // Headers arrive, then the body never finishes until aborted.
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"response\":"));
      signal?.addEventListener("abort", () => controller.error(signal.reason));
    },
  });
  return new Response(stream, { status: 200 });
}

test("a stalled successful body is cut off by the deadline and retried", async () => {
  let calls = 0;
  const signals = [];
  const result = await requestShotstackWithRetry("/edit/v1/render/x", { method: "GET" }, async (_path, init) => {
    calls += 1;
    signals.push(init.signal);
    if (calls === 1) return stalledBody(init.signal);
    return new Response(JSON.stringify({ response: { status: "done" } }), { status: 200 });
  }, { timeoutMs: 40, sleep: noSleep });
  assert.equal(calls, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(result.json.response.status, "done");
});

test("malformed successful JSON is retried rather than trusted", async () => {
  let calls = 0;
  const result = await requestShotstackWithRetry("/ingest/v1/sources/x", { method: "GET" }, async () => {
    calls += 1;
    return new Response(calls === 1 ? "<html>gateway</html>" : "{\"data\":{}}", { status: 200 });
  }, { timeoutMs: 1_000, sleep: noSleep });
  assert.equal(calls, 2);
  assert.deepEqual(result.json, { data: {} });
});

test("5xx is retried and 4xx is returned to the caller unchanged", async () => {
  let calls = 0;
  const result = await requestShotstackWithRetry("/edit/v1/render/x", { method: "GET" }, async () => {
    calls += 1;
    return new Response(calls === 1 ? "busy" : "{\"message\":\"nope\"}", { status: calls === 1 ? 503 : 404 });
  }, { timeoutMs: 1_000, sleep: noSleep });
  assert.equal(calls, 2);
  assert.equal(result.status, 404);
  assert.equal(result.ok, false);
});

const { downloadShotstackOutput } = await import(pathToFileURL(path.join(temp, "shotstack.js")));
const { readdir } = await import("node:fs/promises");
const renderUrl = "https://cdn.shotstack.io/out/render.mp4";

test("cancelling a job stops an in-flight download and all its retries, leaving no file", async () => {
  const dir = path.join(temp, "renders-cancel");
  const parent = new AbortController();
  let calls = 0;
  const pending = downloadShotstackOutput(renderUrl, "job-1", {
    signal: parent.signal, resultDir: dir, sleep: noSleep,
    fetchImpl: async (_url, init) => { calls += 1; return stalledBody(init.signal); },
  });
  setTimeout(() => parent.abort(new Error("JOB_ATTEMPT_DEADLINE")), 30);
  await assert.rejects(pending, /JOB_ATTEMPT_DEADLINE/);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls, 1, "no retry after the parent was cancelled");
  assert.deepEqual(await readdir(dir).catch(() => []), []);
});

test("a late download from an old attempt and a retry write different files", async () => {
  const dir = path.join(temp, "renders-overlap");
  const body = (text) => new Response(text, { status: 200 });
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  const old = downloadShotstackOutput(renderUrl, "job-2", {
    resultDir: dir, sleep: noSleep,
    fetchImpl: async () => { await oldGate; return body("old-attempt"); },
  });
  const fresh = await downloadShotstackOutput(renderUrl, "job-2", {
    resultDir: dir, sleep: noSleep, fetchImpl: async () => body("new-attempt"),
  });
  releaseOld();
  const stale = await old;
  assert.notEqual(stale, fresh);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(fresh, "utf8"), "new-attempt");
});
