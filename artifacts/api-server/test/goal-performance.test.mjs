import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "goal-performance-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: ["goalPerformance", "broadcastAudio", "voiceCatalogue", "voiceTiming", "commentaryPersonalisation"].map(
    name => path.resolve(import.meta.dirname, "../src/lib", `${name}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
});
const load = name => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { ensureVerifiedGoalCalls, goalCry } = await load("goalPerformance");
const { broadcastSpeechRequest } = await load("broadcastAudio");
const { getCommentaryVoicePerformance, voiceCatalogue } = await load("voiceCatalogue");
const { planVoiceSlots } = await load("voiceTiming");
const { ensurePersonalisation } = await load("commentaryPersonalisation");
const diego = "SxQeHbQflWybAz4UUcEn";
const rafa = "pPBsFdVmaF5YyUFXSyiK";
const sami = "68ZJvgd1Npt0M123CuRa";
const daniel = "onwK4e9ZLuTAKqWW03F9";
const line = (startSeconds, spokenText, delivery = "composed") =>
  ({ startSeconds, spokenText, delivery, targetDurationSeconds: 1.5 });
const goal = (timestampSeconds = 17.25, confidence = 0.92) =>
  ({ kind: "goal", timestampSeconds, confidence, description: "Ball crosses the line." });
const run = (options = {}) => ensureVerifiedGoalCalls({
  segments: [line(15.3, "They lay it across!"), line(17.25, "The team score!"), line(19.5, "Team goal.")],
  events: [goal()], durationSeconds: 20.94, language: "en", voiceId: diego, ...options,
});

test("the reported Classic/Diego goal gets a sustained call and real airtime", () => {
  const result = run();
  const call = result.find(s => s.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.equal(call.startSeconds, 17.25);
  assert.match(call.spokenText, /go{3,}al/i);
  assert(!result.some(s => s.spokenText === "Team goal."));
  assert(planVoiceSlots(result, 20.94).find(s => s.segment === call).slotSeconds >= 3.3);
  const profile = getCommentaryVoicePerformance(diego);
  const request = broadcastSpeechRequest({
    text: call.spokenText, delivery: call.delivery, personality: "professional",
    goalCallStyle: profile.goalCallStyle, voiceSpeed: profile.speed,
  });
  assert.match(request.text, /\[shouts\]/);
});
for (const [language, voiceId, expected] of [
  ["es", diego, /¡Gooooool!/], ["pt-BR", rafa, /Gooooool!/], ["ar", sami, /جو{3,}ل!/],
]) {
  test(`verified goals receive a native ${language} celebration`, () => {
    assert.match(run({ language, voiceId }).find(s => s.delivery.startsWith("CONFIRMED_GOAL_CALL")).spokenText, expected);
  });
}
test("traditional British delivery remains different from stadium shouting", () => {
  const call = run({ voiceId: daniel }).find(s => s.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.match(call.spokenText, /^Goal!/);
  const request = broadcastSpeechRequest({
    text: call.spokenText, delivery: call.delivery, personality: "professional",
    goalCallStyle: getCommentaryVoicePerformance(daniel).goalCallStyle,
  });
  assert(!request.text.includes("[shouts]"));
});
test("existing voice-specific sustained phrasing survives the goal guard", () => {
  const call = "Gooooal! That is magnificent!";
  assert.equal(run({ segments: [line(17.4, call)] })[0].spokenText, call);
});
test("a save, tackle, shot, description mentioning goal or low confidence never creates a goal call", () => {
  for (const event of [
    { ...goal(), kind: "save" }, { ...goal(), kind: "tackle" },
    { ...goal(), kind: "shot", description: "Towards goal!" }, goal(17.25, 0.3),
    goal(NaN), goal(21), goal(-1),
  ]) {
    const segments = [line(17.25, "What a moment!")];
    assert.deepEqual(run({ events: [event], segments }), segments);
  }
});
test("a subsequent real action is not removed for celebration", () => {
  const next = line(19, "Play restarts.");
  const result = run({
    segments: [line(17.25, "They score!"), next],
    events: [goal(), { ...goal(19), kind: "pass" }],
  });
  assert(result.includes(next));
  assert(planVoiceSlots(result, 20.94)[0].slotSeconds < 2);
});
test("a goal at clip start survives personalisation", () => {
  const result = run({ segments: [], events: [goal(0)], durationSeconds: 5 });
  const named = ensurePersonalisation(result, ["Alex", "United"]);
  assert.match(named[0].spokenText, /go{3,}al/i);
  assert.match(named[0].spokenText, /Alex/);
  assert.equal(named[0].startSeconds, 0);
});
test("every approved voice has a unique direction; protected goal words work in all languages", () => {
  const directions = Object.keys(voiceCatalogue).map(id => getCommentaryVoicePerformance(id).direction);
  assert.equal(new Set(directions).size, directions.length);
  for (const [language, text] of [["en", "And Gooooal!"], ["es", "¡Gooooool!"], ["pt-BR", "É goooool!"], ["ar", "جوووول!"]]) {
    assert(goalCry(text, language));
  }
});
