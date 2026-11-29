import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "adaptive-voices-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: ["adaptiveVoiceTracks", "voiceCatalogue", "commentaryPersonalisation", "goalPerformance"].map(
    name => path.resolve(import.meta.dirname, "../src/lib", `${name}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
});
const load = name => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { fitAdaptiveVoiceTracks } = await load("adaptiveVoiceTracks");
const { voiceCatalogue, getCommentaryVoicePerformance, verifiedGoalCall } = await load("voiceCatalogue");
const { mentionsName } = await load("commentaryPersonalisation");
const line = (startSeconds, spokenText, delivery = "lively") =>
  ({ startSeconds, spokenText, delivery, targetDurationSeconds: 1 });
const goal = (time, text = "Gooooal!") => line(time, text, "CONFIRMED_GOAL_CALL; explosive");
const names = ["Alex", "Riverside Rangers"];
const success = (slot, duration, spokenText = slot.segment.spokenText) =>
  ({ ok: true, value: { path: `/audio/${slot.index}`, duration, segment: { ...slot.segment, spokenText, targetDurationSeconds: duration } } });
const rejected = { ok: false, reason: "too_long_after_shortening" };
function verify(lines, clipDuration, required = names) {
  for (const name of required) assert(lines.some(({ segment }) => mentionsName(segment.spokenText, name)), name);
  for (let i = 0; i < lines.length; i++) {
    assert(lines[i].segment.startSeconds >= 0);
    assert(lines[i].segment.startSeconds + lines[i].duration <= clipDuration - 0.04);
    if (i) assert(lines[i - 1].segment.startSeconds + lines[i - 1].duration <= lines[i].segment.startSeconds - 0.14);
  }
}
const run = (options = {}) => fitAdaptiveVoiceTracks({
  segments: [line(0, "Alex's Riverside Rangers!"), line(1.5, "Forward!"), goal(6.5, "Gooooal! Riverside Rangers!")],
  clipDuration: 15.022589, requiredNames: names, language: "en", voiceId: "pPBsFdVmaF5YyUFXSyiK",
  fit: async slot => slot.index === 0 ? rejected : success(slot, Math.min(slot.slotSeconds, 1.6)),
  ...options,
});

test("the reported short opener recovers the player name in measured free air", async () => {
  const result = await run();
  verify(result.lines, 15.022589);
  assert(result.recovered > 0);
  assert.equal(result.lines.find(l => l.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")).segment.startSeconds, 6.5);
  assert(result.lines.some(l => l.segment.delivery.startsWith("PERSONALISATION_LABEL")));
});

test("optional chatter yields space without sacrificing the goal or existing names", async () => {
  const result = await run({
    clipDuration: 10,
    segments: [line(0, "Chatter"), line(2, "More"), goal(4, "Gooooal! Riverside Rangers!"), line(7, "Reaction"), line(8.5, "More")],
    fit: async slot => {
      const duration = slot.segment.delivery.startsWith("PERSONALISATION_LABEL") ? 2.5 : Math.min(1.7, slot.slotSeconds);
      return duration <= slot.slotSeconds ? success(slot, duration) : rejected;
    },
  });
  verify(result.lines, 10);
  assert(result.lines.some(l => l.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
});

test("separate names can use separate gaps when the combined label is too long", async () => {
  const result = await run({
    clipDuration: 10, segments: [goal(4)],
    fit: async slot => {
      const isLabel = slot.segment.delivery.startsWith("PERSONALISATION_LABEL");
      const duration = isLabel ? (names.every(n => mentionsName(slot.segment.spokenText, n)) ? 8 : 2) : 2;
      return duration <= slot.slotSeconds ? success(slot, duration) : rejected;
    },
  });
  verify(result.lines, 10);
});

test("an omitted goal is repaired at its original timestamp, not silently lost", async () => {
  const result = await run({
    requiredNames: [], segments: [goal(4), line(4.8, "Optional")], clipDuration: 10,
    fit: async slot => slot.slotSeconds >= 1.5 ? success(slot, 1.5) : rejected,
  });
  assert(result.lines.some(l => l.segment.startSeconds === 4 && l.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
  verify(result.lines, 10, []);
});

test("impossible last-frame goals degrade without inventing earlier speech", async () => {
  const result = await run({
    requiredNames: [], segments: [line(2, "Driving forward!"), goal(9.8)], clipDuration: 10,
    fit: async slot => slot.segment.delivery.startsWith("CONFIRMED_GOAL_CALL") ? rejected : success(slot, 1.2),
  });
  assert(!result.lines.some(l => l.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
  assert(result.degraded.some(item => item.startsWith("goal_call_omitted_at_9.8")));
  verify(result.lines, 10, []);
});

test("a clip with no speakable lines at all still fails explicitly", async () => {
  await assert.rejects(run({
    requiredNames: [], segments: [goal(9.8)], clipDuration: 10,
    fit: async () => rejected,
  }), /VOICE_NO_LINES_FIT/);
});

test("provider failures propagate instead of silently substituting another voice", async () => {
  await assert.rejects(run({ fit: async () => { throw new Error("ELEVENLABS_HTTP_429"); } }), /ELEVENLABS_HTTP_429/);
});

test("omitted build-up uses a wider measured window without moving the action or goal", async () => {
  const result = await run({
    requiredNames: [], clipDuration: 10,
    segments: [line(0, "The keeper finds the defender!"), line(0.8, "A touch!"), goal(5)],
    fit: async slot => {
      if (slot.segment.spokenText === "A touch!") return rejected;
      const duration = slot.segment.delivery.startsWith("CONFIRMED_GOAL_CALL") ? 2 : 2.5;
      return duration <= slot.slotSeconds ? success(slot, duration) : rejected;
    },
  });
  assert(result.lines.some(item => item.segment.startSeconds === 0 &&
    item.segment.spokenText === "The keeper finds the defender!"));
  assert(result.lines.some(item => item.segment.startSeconds === 5 &&
    item.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
  verify(result.lines, 10, []);
});

for (const clipDuration of [7, 10, 15, 30]) {
  test(`${clipDuration}s connected micro-phrases may run slightly late but never predict actions or cross the goal`, async () => {
    const goalTime = clipDuration - 2;
    const namedTime = goalTime - 3;
    const calls = [];
    const result = await run({
      requiredNames: ["Alex", "United"], clipDuration,
      segments: [
        line(0, "United move forward!"),
        line(namedTime, "Alex gets to it!"),
        line(namedTime + 0.8, "Into the box!"),
        goal(goalTime, "Gooooal! United!"),
      ],
      fit: async slot => {
        calls.push(slot);
        const seconds = slot.segment.spokenText === "Alex gets to it!" ? 1.25 : 1;
        return seconds <= slot.slotSeconds ? success(slot, seconds) : rejected;
      },
    });
    verify(result.lines, clipDuration, ["Alex", "United"]);
    assert(result.lines.some(line => line.segment.spokenText === "Alex gets to it!"));
    const action = result.lines.find(line => line.segment.spokenText === "Into the box!");
    assert(action);
    assert(action.segment.startSeconds >= namedTime + 0.8);
    assert(action.segment.startSeconds - (namedTime + 0.8) <= 1.25);
    assert.equal(result.lines.find(line => line.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")).segment.startSeconds, goalTime);
    assert(calls.filter(slot => !slot.segment.delivery.startsWith("CONFIRMED_GOAL_CALL"))
      .every(slot => slot.segment.startSeconds + slot.slotSeconds <= goalTime - 0.15 + 0.01));
  });
}

test("names cannot be claimed by an invalid cache or a fallback omitting them", async () => {
  await assert.rejects(run({
    fit: async slot => success(slot, 0.3, "Anonymous commentary"),
  }), /PERSONALISATION_DID_NOT_FIT/);
});

test("a name displaces a non-goal action call when no other airtime exists", async () => {
  // Shot calls fill every gap; the name label only fits by replacing one.
  const segments = [line(0, "Shot!"), line(2, "Shot again!"), line(4, "Another shot!"), line(6, "Saved!")];
  const events = segments.map(s => ({ kind: "shot", timestampSeconds: s.startSeconds, confidence: 0.9, description: "shot" }));
  const result = await run({
    requiredNames: ["Alex"], segments, events, clipDuration: 8,
    fit: async slot => {
      const duration = slot.segment.delivery.startsWith("PERSONALISATION_LABEL") ? 1.2 : Math.min(1.85, slot.slotSeconds);
      return duration <= slot.slotSeconds ? success(slot, duration) : rejected;
    },
  });
  verify(result.lines, 8, ["Alex"]);
});

test("overlong audio is rejected even if a speech adapter incorrectly marks it successful", async () => {
  await assert.rejects(run({ fit: async slot => success(slot, slot.slotSeconds + 1) }),
    /VOICE_GOAL_DID_NOT_FIT|PERSONALISATION_DID_NOT_FIT|VOICE_NO_LINES_FIT/);
});

test("non-goals never gain a goal call during name recovery", async () => {
  const result = await run({ segments: [line(0, "A save!"), line(1.5, "What a tackle!")] });
  verify(result.lines, 15.022589);
  assert(!result.lines.some(l => l.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
});

test("name recovery preserves the selected player's verified key contribution", async () => {
  const result = await run({
    segments: [line(0, "Chatter"), line(3, "What a save!"), goal(6.5)],
    events: [{ kind: "save", timestampSeconds: 3, confidence: 0.95,
      actorRole: "featured", attributionConfidence: 0.95 }],
    fit: async slot => {
      const seconds = slot.segment.delivery.startsWith("PERSONALISATION_LABEL") ? 2.5 : 2;
      return seconds <= slot.slotSeconds ? success(slot, seconds) : rejected;
    },
  });
  verify(result.lines, 15.022589);
  assert(result.lines.some(line => line.segment.spokenText === "What a save!" && line.segment.startSeconds === 3));
});

test("the model's chosen name moment is kept without a forced extra reception call", async () => {
  const playerName = "Mandy";
  const result = await run({
    primaryPlayerName: playerName,
    requiredNames: [playerName, "Southall Rangers"],
    segments: [
      line(0, "Ball forward!"),
      line(1.5, "Ball forward, into space!"),
      line(3.5, "Mandy takes it!", "FEATURED_PLAYER_MOMENT"),
      line(4.55, "Into the box!"),
      goal(6.5, "Gooooal! Southall Rangers!"),
    ],
    events: [{
      kind: "reception", timestampSeconds: 3.5, confidence: 0.85,
      actorRole: "featured", recipientRole: "unknown",
      attributionConfidence: 0.68, visualEvidence: "The same selected attacker controls the pass in stride.",
    }],
    fit: async slot => {
      const duration = slot.segment.delivery === "FEATURED_PLAYER_MOMENT" ? 0.85
        : slot.segment.delivery.startsWith("CONFIRMED_GOAL_CALL") ? 4.83
          : slot.segment.startSeconds === 1.5 ? 1.83
            : slot.segment.startSeconds === 4.55 ? 1.57 : 1.1;
      return duration <= slot.slotSeconds ? success(slot, duration) : rejected;
    },
  });
  verify(result.lines, 15.022589, [playerName, "Southall Rangers"]);
  assert(result.lines.some(line =>
    line.segment.delivery === "FEATURED_PLAYER_MOMENT" &&
    line.segment.spokenText === "Mandy takes it!" &&
    line.segment.startSeconds === 3.5));
  assert(!result.lines.some(line => line.segment.delivery.startsWith("FEATURED_PLAYER_FIRST_TOUCH")));
});

test("a reception does not override the model's choice to name a later key contribution", async () => {
  const result = await run({
    primaryPlayerName: "Alex",
    segments: [line(0, "Forward!"), line(3, "He controls it!"), goal(6.5, "Gooooal! Alex! Riverside Rangers!")],
    events: [{
      kind: "reception", timestampSeconds: 3, actorRole: "featured",
      confidence: 0.9, attributionConfidence: 0.8, visualEvidence: "The selected attacker controls the pass.",
    }],
    fit: async slot => success(slot, 1),
  });
  verify(result.lines, 15.022589);
  assert.equal(result.lines.length, 3);
  assert.equal(result.lines[1].segment.spokenText, "He controls it!");
  assert(result.lines[2].segment.spokenText.includes("Alex"));
});

for (const [voiceId, voice] of Object.entries(voiceCatalogue)) {
  for (const language of voice.languages ?? ["en"]) {
    for (const personality of ["professional", "epic", "hilarious", "savage"]) {
      test(`${voice.name} / ${language} / ${personality}: 10–30s timing matrix`, async () => {
        for (const duration of [10, 15.022589, 20, 30]) {
          for (const scenario of ["early-goal", "late-goal", "no-goal"]) {
            const goalTime = scenario === "early-goal" ? 0 : duration - 3.5;
            const profile = getCommentaryVoicePerformance(voiceId);
            const segments = scenario === "no-goal"
              ? [line(0, "Optional"), line(1, "Optional")]
              : [line(0, "Optional"), goal(goalTime, verifiedGoalCall(language, profile.goalCallStyle, 3.4))]
                .filter(s => s.startSeconds !== 0 || scenario !== "early-goal" || s.delivery.startsWith("CONFIRMED"));
            const result = await run({
              segments, clipDuration: duration, voiceId, language,
              fit: async slot => {
                // Deliberate stress: the same text takes different measured time per voice.
                const seconds = slot.segment.delivery.startsWith("PERSONALISATION_LABEL") ? 2.8 / profile.speed
                  : slot.segment.delivery.startsWith("CONFIRMED") ? 3.2 / profile.speed : 1.4 / profile.speed;
                return seconds <= slot.slotSeconds ? success(slot, seconds) : rejected;
              },
            });
            verify(result.lines, duration);
            assert.equal(result.lines.filter(l => l.segment.delivery.startsWith("CONFIRMED")).length, scenario === "no-goal" ? 0 : 1);
          }
        }
      });
    }
  }
}
