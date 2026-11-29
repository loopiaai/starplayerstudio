import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "resilience-"));
await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/lib/providerResilience.ts")],
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
});
const { resilientCall, isTransientProviderError, ProviderTimeoutError } =
  await import(pathToFileURL(path.join(temp, "providerResilience.js")));
test.after(() => rm(temp, { recursive: true, force: true }));

const noSleep = async () => {};

test("a hung provider is cut off by the deadline and retried", async () => {
  let calls = 0;
  const signals = [];
  const value = await resilientCall("hung", async (signal) => {
    calls += 1;
    signals.push(signal);
    if (calls === 1) return new Promise(() => {}); // never settles
    return "ok";
  }, { attempts: 3, timeoutMs: 30, sleep: noSleep });
  assert.equal(value, "ok");
  assert.equal(calls, 2);
  assert.equal(signals[0].aborted, true, "the hung attempt is aborted, not leaked");
});

test("a provider that always hangs fails with a timeout after bounded attempts", async () => {
  let calls = 0;
  await assert.rejects(
    resilientCall("always-hung", async () => { calls += 1; return new Promise(() => {}); },
      { attempts: 3, timeoutMs: 20, sleep: noSleep }),
    (error) => error instanceof ProviderTimeoutError,
  );
  assert.equal(calls, 3);
});

test("transient HTTP, network, malformed JSON and schema errors are retried", async () => {
  const transient = [
    Object.assign(new Error("ELEVENLABS_HTTP_503"), {}),
    new Error("SHOTSTACK_HTTP_429"),
    Object.assign(new Error("Overloaded"), { status: 529 }),
    new TypeError("fetch failed"),
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    new SyntaxError("Unexpected token } in JSON"),
    Object.assign(new Error("[]"), { name: "ZodError" }),
    new Error("MODEL_RETURNED_INVALID_JSON"),
  ];
  for (const error of transient) {
    let calls = 0;
    const value = await resilientCall("flaky", async () => {
      calls += 1;
      if (calls === 1) throw error;
      return calls;
    }, { attempts: 3, timeoutMs: 1_000, sleep: noSleep });
    assert.equal(value, 2, `${error.name}: ${error.message} should be retried`);
  }
});

test("permanent errors fail fast without spending more attempts", async () => {
  const permanent = [
    new Error("ELEVENLABS_HTTP_401"),
    Object.assign(new Error("bad request"), { status: 400 }),
    new Error("ELEVENLABS_VOICES_PERMISSION_MISSING"),
    new Error("ELEVENLABS_VOICE_NOT_AVAILABLE"),
    new Error("JOB_SUPERSEDED"),
  ];
  for (const error of permanent) {
    let calls = 0;
    await assert.rejects(resilientCall("permanent", async () => { calls += 1; throw error; },
      { attempts: 4, timeoutMs: 1_000, sleep: noSleep }));
    assert.equal(calls, 1, `${error.message} must not be retried`);
    assert.equal(isTransientProviderError(error), false);
  }
});

test("the last error is surfaced after retries are exhausted", async () => {
  let calls = 0;
  await assert.rejects(
    resilientCall("exhaust", async () => { calls += 1; throw new Error(`ELEVENLABS_HTTP_50${calls}`); },
      { attempts: 3, timeoutMs: 1_000, sleep: noSleep }),
    /ELEVENLABS_HTTP_503/,
  );
});
