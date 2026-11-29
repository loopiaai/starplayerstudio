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
const { tidyPerformance, placeLines, premiumCommentaryPrompt, simpleCommentaryEnabled, crowdCuesFromTracks, voiceDelivery } =
  await import(pathToFileURL(path.join(temp, "simpleCommentary.js")));

test("premium is on by default; legacy only when explicitly requested", () => {
  delete process.env.COMMENTARY_MODE;
  assert.equal(simpleCommentaryEnabled(), true);
  process.env.COMMENTARY_MODE = "legacy";
  assert.equal(simpleCommentaryEnabled(), false);
  delete process.env.COMMENTARY_MODE;
});

test("brief makes the selected player the hero, at their biggest moment", () => {
  const prompt = premiumCommentaryPrompt({ durationSeconds: 18, personality: "epic", focusMode: "player",
    playerName: "Mandy", teamName: "Southall Rangers", language: "en", voiceId: "x", focusNote: null });
  assert.match(prompt, /THE STAR: "Mandy" of "Southall Rangers"/);
  assert.match(prompt, /never tacked on as a label/);
  assert.match(prompt, /Only call a goal if you see the ball go in/);
  assert.match(prompt, /let the crowd roar/);
  assert.match(prompt, /"crowd":\[/);
});

test("lines keep their exact words, in order, inside the clip", () => {
  const out = tidyPerformance({ lines: [
    { startSeconds: 6.7, text: "GOOOAL! Mandy!", energy: "peak" },
    { startSeconds: 0.2, text: "Rangers break forward", energy: "building" },
    { startSeconds: 17.8, text: "too late", energy: "calm" },
  ], crowd: [] }, 18);
  assert.deepEqual(out.map(s => s.spokenText), ["Rangers break forward", "GOOOAL! Mandy!"]);
  assert.equal(out[1].delivery, "explosive");
});

test("crowd follows the commentator's cues, and moves with the line it belongs to", () => {
  const segments = tidyPerformance({ lines: [
    { startSeconds: 0.3, text: "Rangers on the attack", energy: "building" },
    { startSeconds: 6.7, text: "GOOOAL! Mandy!", energy: "peak" },
  ], crowd: [{ atSeconds: 2, kind: "swell" }, { atSeconds: 6.8, kind: "roar" }] }, 18);
  assert.equal(voiceDelivery(segments[1].delivery), "explosive", "crowd tags never reach the voice");
  // The goal line ended up placed 0.4s later than written; its roar follows it.
  const tracks = [{ startSeconds: 0.3, segment: segments[0] }, { startSeconds: 7.1, segment: segments[1] }];
  const cues = crowdCuesFromTracks(tracks, 18);
  assert.deepEqual(cues.map(c => c.kind), ["swell", "roar"]);
  assert.equal(cues[0].startSeconds, 2);
  assert(Math.abs(cues[1].startSeconds - 7.2) < 0.001);
  assert(cues[1].gain > cues[0].gain, "the goal roar is the loudest moment");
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
