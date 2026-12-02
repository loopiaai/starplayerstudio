import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

await mkdir(path.resolve(import.meta.dirname, "../node_modules/.cache"), { recursive: true });
const temp = await mkdtemp(path.resolve(import.meta.dirname, "../node_modules/.cache/free-clip-unit-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({ entryPoints: [path.resolve(import.meta.dirname, "../src/lib/freeClip.ts")], outdir: temp, bundle: true,
  platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stub-db", setup(b) {
    b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "db", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const db = {}, commentaryJobsTable = {}, freeClipGrantsTable = {};", loader: "js" }));
  } }] });
const { normaliseEmailKey, freeClipLaunchAt, freeClipDailyCap } = await import(pathToFileURL(path.join(temp, "freeClip.js")));

test("one key per real inbox: case, +tags and Gmail dots collapse", () => {
  assert.equal(normaliseEmailKey("Sam.Smith+club@Gmail.com"), "samsmith@gmail.com");
  assert.equal(normaliseEmailKey("s.a.m.smith@googlemail.com"), "samsmith@gmail.com");
  assert.equal(normaliseEmailKey("Sam.Smith+x@outlook.com"), "sam.smith@outlook.com", "dots matter outside Gmail");
  assert.equal(normaliseEmailKey("not-an-email"), null);
  assert.equal(normaliseEmailKey("+tag@gmail.com"), null);
});

test("offer is off unless a launch time is set; daily cap defaults to 300", () => {
  assert.equal(freeClipLaunchAt({}), null);
  assert.equal(freeClipLaunchAt({ FREE_CLIP_LAUNCH_AT: "nonsense" }), null);
  assert.equal(freeClipLaunchAt({ FREE_CLIP_LAUNCH_AT: "2026-12-02T00:00:00Z" }).toISOString(), "2026-12-02T00:00:00.000Z");
  assert.equal(freeClipDailyCap({}), 300);
  assert.equal(freeClipDailyCap({ FREE_CLIP_DAILY_CAP: "50" }), 50);
});
