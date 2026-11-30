import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { audioTimingReport } from "./audio-timing-report.mjs";

const root = path.resolve(import.meta.dirname, "..");
await mkdir(path.join(root, ".data"), { recursive: true });
const temp = await mkdtemp(path.join(root, ".data/timing-report-"));
after(() => rm(temp, { recursive: true, force: true }));
const bundle = path.join(temp, "evidence.mjs");
await build({ entryPoints: [path.join(root, "src/lib/voiceTimingEvidence.ts")],
  outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external" });
const { placedAudioTimingEvidence } = await import(pathToFileURL(bundle));
const goal = {
  startSeconds: 17.2, targetDurationSeconds: 2, spokenText: "PRIVATE NAME",
  delivery: "excited; must=m1:goal@17.20; private note",
};
const placed = placedAudioTimingEvidence([goal], [{
  startSeconds: 17.04, speechAt: 17.22, goalWordAt: 17.3,
  path: "https://private.invalid/media?signature=SECRET",
  segment: { ...goal, startSeconds: 17.04, targetDurationSeconds: 2.136 },
}]);

test("placed evidence retains precise numbers and offsets without private inputs", () => {
  assert.deepEqual(placed, {
    version: 1, source: "synthesis-alignment-plus-placement",
    independentlyVerifiedDeliveredAudio: false,
    essentialCalls: [{
      segmentIndex: 0, kind: "goal", anchorSeconds: 17.2, placed: true,
      trackStartSeconds: 17.04, durationSeconds: 2.136,
      speechAtSeconds: 17.22, speechOffsetSeconds: 0.02,
      goalWordAtSeconds: 17.3, goalWordOffsetSeconds: 0.1,
    }],
  });
  assert.doesNotMatch(JSON.stringify(placed), /PRIVATE|private|signature|SECRET|https|spokenText|delivery|path/);
});

test("missing calls, absent alignment and non-goal calls never fabricate a measured word", () => {
  const missing = placedAudioTimingEvidence([goal], null).essentialCalls[0];
  assert.equal(missing.placed, false);
  assert.equal(missing.goalWordAtSeconds, null);
  assert.equal(missing.goalWordOffsetSeconds, null);
  const save = { ...goal, delivery: "bright; must=m2:save@0.00" };
  const call = placedAudioTimingEvidence([save], [{ startSeconds: 0, path: "private", segment: save }]).essentialCalls[0];
  assert.equal(call.placed, true);
  assert.equal(call.trackStartSeconds, 0);
  assert.equal(call.speechAtSeconds, null, "placement alone is not word alignment");
  assert.equal(call.speechOffsetSeconds, null);
  assert.equal(call.goalWordOffsetSeconds, null);
  assert.deepEqual(placedAudioTimingEvidence([], []).essentialCalls, []);
});

test("QA keeps model estimates, placement and independent whole-file evidence separate", () => {
  const summary = audioTimingReport([
    { stage: "voice", generation: 1, placedAudioTiming: { essentialCalls: [] } },
    { stage: "voice", generation: 2, placedAudioTiming: placed },
  ], { goalTimingObservation: "Goal approximately 16.6s" }, {
    source: "whole-file-word-timestamps", url: "SIGNED PRIVATE URL",
    essentialCalls: [{ segmentIndex: 0, anchorSeconds: 17.2, wordAtSeconds: 17.24, transcript: "PRIVATE NAME" }],
  });
  assert.deepEqual(summary.placedAudio, placed);
  assert.equal(summary.modelEstimate.independentMeasurement, false);
  assert.equal(summary.modelEstimate.goalTimingObservation, "Goal approximately 16.6s");
  assert.equal(summary.independentWholeFile.essentialCalls[0].offsetSeconds, 0.04);
  assert.doesNotMatch(JSON.stringify(summary), /SIGNED|PRIVATE NAME|transcript/);
  assert.equal(audioTimingReport([]).placedAudio, null, "old logs are unavailable, not a timing pass");
  assert.equal(audioTimingReport([], null, { source: "model-estimate" }).independentWholeFile, null);
});

test("pilot CLI retains the timing contract and supports older run folders", async () => {
  const base = path.join(temp, "pilot");
  for (const name of ["measured", "legacy"]) await mkdir(path.join(base, name), { recursive: true });
  await writeFile(path.join(base, "measured/simple-report.json"),
    JSON.stringify([{ stage: "voice", method: "line-by-line", placedAudioTiming: placed }]));
  await writeFile(path.join(base, "measured/listening.json"),
    JSON.stringify({ goalTimingObservation: "Approximately 16.6s" }));
  await writeFile(path.join(base, "measured/audio-timing-verification.json"), JSON.stringify({
    source: "whole-file-word-timestamps",
    essentialCalls: [{ segmentIndex: 0, anchorSeconds: 17.2, wordAtSeconds: 17.24 }],
  }));
  execFileSync(process.execPath, [path.join(root, "test/pilot-report.mjs"), base]);
  const rows = JSON.parse(await readFile(path.join(base, "pilot-scorecard.json"), "utf8"));
  const measured = rows.find(row => row.clip === "measured");
  assert.deepEqual(measured.measuredGoalOffsetsSeconds, [0.1]);
  assert.equal(measured.audioTiming.independentWholeFile.essentialCalls[0].offsetSeconds, 0.04);
  assert.equal(rows.find(row => row.clip === "legacy").audioTiming.placedAudio, null);
});
