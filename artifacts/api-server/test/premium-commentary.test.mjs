import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "premium-commentary-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: ["commentaryDirection", "broadcastAudio", "voiceTiming", "goalPerformance"].map(
    name => path.resolve(import.meta.dirname, "../src/lib", `${name}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
});
const load = name => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { premiumCommentaryDirection, reviewScriptPacing } = await load("commentaryDirection");
const { planCrowdReactionCues, planCrowdReactions } = await load("broadcastAudio");
const { acceptVoiceTempo } = await load("voiceTiming");
const { ensureVerifiedGoalCalls, compactGoalPhrases } = await load("goalPerformance");
const event = (kind, timestampSeconds, confidence = 0.95) => ({
  kind, timestampSeconds, confidence, description: "Visible action.",
});
const line = (startSeconds, spokenText, targetDurationSeconds = 2) => ({
  startSeconds, spokenText, targetDurationSeconds, delivery: "flowing live play-by-play",
});

test("the creative brief prioritises connected commentary over crowd-only silence", () => {
  const brief = premiumCommentaryDirection(10);
  assert.match(brief, /connected clauses/);
  assert.match(brief, /70–90%/);
  assert.match(brief, /Goal! Goal! Goal!/);
  assert.match(brief, /10\.00 seconds/);
  assert.match(brief, /Never announce an outcome before it happens/);
  assert(!brief.includes("do not narrate every touch"));
  assert(!brief.includes("let the crowd breathe"));
});

for (const duration of [7, 10, 15, 30]) {
  test(`sparse ${duration}s active highlights get an editorial pacing revision`, () => {
    const events = [event("pass", 0), event("reception", duration / 3),
      event("shot", duration * 0.7), event("goal", duration * 0.8)];
    const report = reviewScriptPacing([line(0, "Forward!"), line(duration * 0.8, "Goal!")],
      events, duration, "en");
    assert(report.needsRevision);
    assert(report.estimatedSpeechRatio < 0.6);
  });
}

test("connected action-led phrases do not trigger unnecessary rewrites", () => {
  const segments = [
    line(0, "United work it out from the keeper."),
    line(3, "What a through ball, into the space!"),
    line(6, "Alex is through and shoots!"),
    { ...line(8, "Gooooal! Alex for United!", 1.8), delivery: "CONFIRMED_GOAL_CALL" },
  ];
  const result = reviewScriptPacing(segments,
    [event("pass", 0), event("pass", 3), event("shot", 6), event("goal", 8)], 10, "en");
  assert.equal(result.needsRevision, false);
  assert(result.estimatedSpeechRatio > 0.7);
});

test("a sparse single-action or quiet clip is not padded to meet a speech quota", () => {
  const report = reviewScriptPacing([line(8, "A fine save!")], [event("save", 8)], 15, "en");
  assert.equal(report.needsRevision, false);
});

test("a shot just before a goal cannot suppress the goal roar", () => {
  const cues = planCrowdReactionCues([event("shot", 6), event("goal", 7.2)], 15);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].kind, "goal");
  assert.equal(cues[0].startSeconds, 7.2);
  assert(cues[0].durationSeconds > 3);
  assert.deepEqual(planCrowdReactions([event("shot", 6), event("goal", 7.2)], 15), [7.2]);
});

test("goal and action reactions differ and never use unverified descriptions", () => {
  const cues = planCrowdReactionCues([
    event("save", 2), event("pass", 5), event("goal", 10, 0.4),
    { ...event("carry", 12), description: "Running towards goal" },
    event("goal", 20),
  ], 30);
  assert.deepEqual(cues.map(cue => cue.kind), ["action", "goal"]);
  assert(cues[1].gain > cues[0].gain);
  assert(cues[1].durationSeconds > cues[0].durationSeconds);
});

test("repeated goal cries survive rather than being replaced by a stock fallback", () => {
  const spokenText = "Goal! Goal! Goal! Alex for United!";
  const result = ensureVerifiedGoalCalls({
    segments: [line(4, spokenText)], events: [event("goal", 4)],
    durationSeconds: 15, language: "en", voiceId: "SxQeHbQflWybAz4UUcEn",
  });
  const goal = result.find(segment => segment.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.equal(goal.spokenText, spokenText);
  assert(goal.targetDurationSeconds >= 5);
});

test("a long celebration never removes the next real action", () => {
  const next = line(6, "Back in play!");
  const result = ensureVerifiedGoalCalls({
    segments: [line(4, "Goal! Goal! Goal!"), next],
    events: [event("goal", 4), event("pass", 6)],
    durationSeconds: 15, language: "en", voiceId: "SxQeHbQflWybAz4UUcEn",
  });
  assert(result.includes(next));
  assert(result[0].targetDurationSeconds < 2);
});

test("goal follow-through keeps the player and club in the connected celebration", () => {
  const result = ensureVerifiedGoalCalls({
    segments: [line(4, "Goal! Goal! Goal!"), line(6, "Alex for United!"),
      line(8, "What a finish!")],
    events: [event("goal", 4)], durationSeconds: 15, language: "en",
    voiceId: "SxQeHbQflWybAz4UUcEn",
  });
  const call = result.find(segment => segment.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.match(call.spokenText, /Alex for United!/);
  assert.match(call.spokenText, /What a finish!/);
});

test("two nearby real goals keep their own generated personalised calls", () => {
  const result = ensureVerifiedGoalCalls({
    segments: [line(4, "Goal! Goal! Alex!"), line(8, "Goal! Goal! Jamie!")],
    events: [event("goal", 4), event("goal", 8)], durationSeconds: 15, language: "en",
    voiceId: "SxQeHbQflWybAz4UUcEn",
  });
  const calls = result.filter(segment => segment.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.equal(calls.length, 2);
  assert.match(calls[0].spokenText, /Alex/);
  assert(!calls[0].spokenText.includes("Jamie"));
  assert.match(calls[1].spokenText, /Jamie/);
  assert.equal(calls[1].startSeconds, 8);
});

test("strengthening a flat finish retains its generated personalisation", () => {
  const result = ensureVerifiedGoalCalls({
    segments: [line(4, "Alex scores for United!")], events: [event("goal", 4)],
    durationSeconds: 10, language: "en", voiceId: "SxQeHbQflWybAz4UUcEn",
  });
  assert.match(result[0].spokenText, /go{3,}al/i);
  assert.match(result[0].spokenText, /Alex scores for United!/);
});

test("a long reserved window is not misreported as actual goal speech", () => {
  const report = reviewScriptPacing([
    { ...line(4, "Goal!", 5.5), delivery: "CONFIRMED_GOAL_CALL" },
  ], [event("pass", 0), event("shot", 3), event("goal", 4)], 15, "en");
  assert(report.estimatedSpeechRatio < 0.1);
  assert(report.needsRevision);
});

test("likely overflow is measured as well as estimated coverage", () => {
  const report = reviewScriptPacing([
    line(0, "A very long elaborate sentence that cannot possibly fit this single second."),
    line(1, "Forward!"),
  ], [event("pass", 0)], 7, "en");
  assert.equal(report.estimatedOverflowCount, 1);
});

test("natural voice tempo wins before the last-resort speed adjustment", () => {
  assert.equal(acceptVoiceTempo(1.07, false), true);
  assert.equal(acceptVoiceTempo(1.15, false), false);
  assert.equal(acceptVoiceTempo(1.15, true), true);
  assert.equal(acceptVoiceTempo(1.2, true), false);
  assert.equal(acceptVoiceTempo(null, true), false);
});

test("goal compaction keeps full name clauses and rhythm instead of appearance commentary", () => {
  const result = compactGoalPhrases(
    "Gooooal! Goal, goal, goal for Alex! United celebrate! Alex walks back with hair tied up, and owns this moment!",
    "en", 12, ["Alex", "United"]);
  assert.match(result, /Goal, goal, goal for Alex!/);
  assert.match(result, /United celebrate!/);
  assert(!result.includes("hair tied up"));
});

test("goal compaction requests a semantic rewrite rather than splitting a protected club name", () => {
  assert.equal(compactGoalPhrases(
    "Gooooal! Alex scores a marvellous goal for St. John's United after an extraordinary passage of play!",
    "en", 10, ["Alex", "St. John's United"]), undefined);
});

for (const [language, cry, payoff] of [
  ["en", "Gooooal!", "Alex for United!"],
  ["es", "¡Gooooool!", "¡Alex para United!"],
  ["pt-BR", "Gooooool!", "Alex para United!"],
  ["ar", "جوووول!", "أليكس مع يونايتد!"],
]) {
  test(`whole-phrase goal compaction preserves the ${language} celebration`, () => {
    const names = language === "ar" ? ["أليكس", "يونايتد"] : ["Alex", "United"];
    const result = compactGoalPhrases(
      `${cry} ${payoff} A long incidental description which should not displace the real goal reaction.`,
      language, 7, names);
    assert.equal(result, `${cry} ${payoff}`);
  });
}
