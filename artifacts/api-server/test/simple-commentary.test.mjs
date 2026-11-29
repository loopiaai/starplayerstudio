import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

await mkdir(path.resolve(import.meta.dirname, "../.data"), { recursive: true });
const temp = await mkdtemp(path.resolve(import.meta.dirname, "../.data/simple-commentary-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/lib/simpleCommentary.ts")],
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stub-gemini", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-gemini-ai$/ }, () => ({ path: "gemini", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const ai = {};", loader: "js" }));
  } }],
});
const { tidyLines, placeLines, simpleCommentaryPrompt, simpleCommentaryEnabled } =
  await import(pathToFileURL(path.join(temp, "simpleCommentary.js")));

test("off unless switched on", () => {
  delete process.env.COMMENTARY_MODE;
  assert.equal(simpleCommentaryEnabled(), false);
});

test("prompt makes the selected player the hero and keeps rules short", () => {
  const prompt = simpleCommentaryPrompt({ durationSeconds: 18, personality: "epic", focusMode: "player",
    playerName: "Mandy", teamName: "Southall Rangers", language: "en", voiceId: "x", focusNote: null });
  assert.match(prompt, /"Mandy"/);
  assert.match(prompt, /Only call a goal if you see the ball go in/);
  assert(prompt.split("\n").length <= 12, "keep the brief short");
});

test("lines are kept in order inside the clip, unchanged", () => {
  const out = tidyLines([
    { startSeconds: 6.7, text: "GOOOAL! Mandy!", energy: "peak" },
    { startSeconds: 0.2, text: "Rangers break forward", energy: "building" },
    { startSeconds: 17.8, text: "too late", energy: "calm" },
  ], 18);
  assert.deepEqual(out.map(s => s.spokenText), ["Rangers break forward", "GOOOAL! Mandy!"]);
  assert.equal(out[1].delivery, "explosive");
});

test("overlapping lines wait their turn; a line past the end is dropped, never cut", () => {
  const seg = (startSeconds) => ({ startSeconds, spokenText: "x", delivery: "steady", targetDurationSeconds: 1 });
  const placed = placeLines([
    { segment: seg(0), duration: 3 },
    { segment: seg(2), duration: 1 },
    { segment: seg(9), duration: 3 },
  ], 10);
  assert.deepEqual(placed, [{ index: 0, startSeconds: 0 }, { index: 1, startSeconds: 3.1 }]);
});
