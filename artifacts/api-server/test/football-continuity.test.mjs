import assert from "node:assert/strict";
import { test, after } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "football-continuity-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: ["footballContinuity", "commentaryFocus"].map(name =>
    path.resolve(import.meta.dirname, `../src/lib/${name}.ts`)),
  bundle: true, platform: "node", format: "esm", outdir: temp,
});
const { continuityWindows, overviewFrames, groundFootballEvents, reconcilePlayerAttributions } =
  await import(pathToFileURL(path.join(temp, "footballContinuity.js")));
const { normalizeStoryFocus } = await import(pathToFileURL(path.join(temp, "commentaryFocus.js")));
const frames = Array.from({ length: 120 }, (_, i) => ({ path: `frame-${i}`, timestampSeconds: i / 4 }));
const reception = {
  kind: "reception", timestampSeconds: 3, description: "The receiver controls the pass.",
  confidence: 0.95, actorRole: "featured", recipientRole: "unknown",
  attributionConfidence: 0.92, visualEvidence: "Same dark kit, continuous run from first touch to shot.",
};

test("detailed windows overlap and cover the entire extracted sequence", () => {
  const windows = continuityWindows(frames);
  assert.equal(windows[0].at(-1).path, windows[1][3].path);
  assert.equal(windows.at(-1).at(-1).path, frames.at(-1).path);
  assert.equal(new Set(windows.flat().map(frame => frame.path)).size, frames.length);
});
test("whole-clip guide includes beginning and end without unbounded image count", () => {
  const overview = overviewFrames(frames);
  assert.equal(overview.length, 24);
  assert.equal(overview[0], frames[0]);
  assert.equal(overview.at(-1), frames.at(-1));
  assert.deepEqual(overviewFrames(frames.slice(0, 4)), frames.slice(0, 4));
});
test("the video model's evidenced featured role remains attributable", () => {
  assert.equal(groundFootballEvents([reception], 15)[0].actorRole, "featured");
});
test("a global overview score no longer caps clear local event attribution", () => {
  const localEvent = { ...reception, attributionConfidence: 0.48 };
  const [result] = groundFootballEvents([localEvent], 15);
  assert.equal(result.actorRole, "featured");
  assert.equal(result.attributionConfidence, 0.48);
  assert.equal(groundFootballEvents([{ ...reception, visualEvidence: "" }], 15)[0].actorRole, "unknown");
});
test("uncertain player identity stays unknown even when the action itself is clear", () => {
  const uncertain = { ...reception, actorRole: "unknown", attributionConfidence: 0.68 };
  const [result] = groundFootballEvents([uncertain], 15);
  assert.equal(result.confidence, 0.95);
  assert.equal(result.actorRole, "unknown");
});
test("continuous visual evidence and an explicit cue can support the selected player", () => {
  assert.equal(groundFootballEvents([reception], 15)[0].actorRole, "featured");
});
test("passer and receiver roles stay separate across overlap deduplication", () => {
  const pass = { ...reception, kind: "pass", timestampSeconds: 1.5, actorRole: "other", recipientRole: "featured" };
  const result = groundFootballEvents([pass, reception, { ...reception, timestampSeconds: 3.25, confidence: 0.8 }], 15);
  assert.equal(result.length, 2);
  assert.equal(result[0].actorRole, "other");
  assert.equal(result[0].recipientRole, "featured");
  assert.equal(result[1].actorRole, "featured");
  assert.equal(result[1].timestampSeconds, 3);
});
test("out-of-clip and low-confidence actions are removed", () => {
  assert.deepEqual(groundFootballEvents([{ ...reception, confidence: 0.4 }, { ...reception, timestampSeconds: 15 }], 15), []);
});
test("team focus keeps the sequence but removes individual labels", () => {
  const result = groundFootballEvents([reception], 15, "team");
  assert.equal(result.length, 1);
  assert.equal(result[0].actorRole, "unknown");
  assert.equal(result[0].recipientRole, "unknown");
  assert.equal(result[0].attributionConfidence, 0);
});
test("whole-play identity review corrects roles without changing action facts", () => {
  const unknown = { ...reception, actorRole: "unknown", attributionConfidence: 0.48 };
  const reviewed = reconcilePlayerAttributions([unknown], [{
    eventIndex: 0, actorRole: "featured", recipientRole: "unknown",
    attributionConfidence: 0.83, visualEvidence: "Continuous tracking of the same selected receiver.",
    kind: "goal", timestampSeconds: 0, confidence: 1,
  }]);
  assert.equal(reviewed[0].actorRole, "featured");
  assert.equal(reviewed[0].kind, "reception");
  assert.equal(reviewed[0].timestampSeconds, reception.timestampSeconds);
  assert.equal(reviewed[0].confidence, reception.confidence);
  assert.equal(unknown.actorRole, "unknown");
});
test("whole-play review can correct a wrong assignment without claiming to know an ambiguous player", () => {
  const reviewed = reconcilePlayerAttributions([reception, { ...reception, timestampSeconds: 6 }], [{
    eventIndex: 0, actorRole: "other", recipientRole: "unknown",
    attributionConfidence: 0.92, visualEvidence: "Passer and featured receiver are different people.",
  }, {
    eventIndex: 1, actorRole: "featured", recipientRole: "unknown",
    attributionConfidence: 0.9, visualEvidence: "",
  }]);
  assert.equal(reviewed[0].actorRole, "other");
  assert.equal(reviewed[1].actorRole, "unknown");
});
test("team story needs a club but does not require or retain a player identity", () => {
  assert.deepEqual(normalizeStoryFocus({
    focusMode: "team", teamName: " Southall Tigers ", playerName: "Mandy", playerRole: "forward",
  }), {
    focusMode: "team", playerName: null, teamName: "Southall Tigers",
    playerRole: null, playerCue: null, focusNote: null,
  });
  assert.equal(normalizeStoryFocus({ focusMode: "team", teamName: " " }), null);
});
test("player spotlight requires a subject and preserves role, cue and request", () => {
  assert.equal(normalizeStoryFocus({ focusMode: "player", teamName: "Southall Tigers" }), null);
  assert.deepEqual(normalizeStoryFocus({
    focusMode: "player", teamName: "Southall Tigers", playerName: " Mandy ",
    playerRole: "defender", playerCue: " number 4 ", focusNote: " key tackles ",
  }), {
    focusMode: "player", playerName: "Mandy", teamName: "Southall Tigers",
    playerRole: "defender", playerCue: "number 4", focusNote: "key tackles",
  });
});

test("modest-confidence amateur footage is kept by the relaxed paid fallback only", () => {
  const modest = { ...reception, confidence: 0.45 };
  assert.equal(groundFootballEvents([modest], 15).length, 0, "strict pass ignores it");
  assert.equal(groundFootballEvents([modest], 15, "player", 0.35).length, 1, "relaxed pass keeps it");
  assert.equal(groundFootballEvents([{ ...modest, confidence: 0.2 }], 15, "player", 0.35).length, 0);
});
