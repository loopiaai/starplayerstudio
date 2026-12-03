import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

await mkdir(path.resolve(import.meta.dirname, "../.data"), { recursive: true });
const temp = await mkdtemp(path.resolve(import.meta.dirname, "../.data/premium-commentary-"));
after(() => rm(temp, { recursive: true, force: true }));
const stubs = {
  "@workspace/integrations-gemini-ai": "export const ai = { models: { generateContent: (...a) => globalThis.__gemini(...a) } };",
  "@workspace/integrations-anthropic-ai": "export const anthropic = { messages: { create: (...a) => globalThis.__claude(...a) } };",
};
await build({
  entryPoints: ["simpleCommentary", "premiumTimeline", "premiumWriter", "premiumListen", "broadcastAudio", "commentaryBriefs"]
    .map(n => path.resolve(import.meta.dirname, `../src/lib/${n}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-(gemini|anthropic)-ai$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
  } }],
});
const load = n => import(pathToFileURL(path.join(temp, `${n}.js`)));
const premium = await load("simpleCommentary");
const { simpleCommentaryEnabled, placeLines, crowdCuesFromTracks, voiceDelivery, essentialProblems, performCommentary, goalTimesFromEvents,
  launchCrowdCues, keyMomentTimesFromEvents } = premium;
const { buildTimeline, applyGoalCheck, seePrompt, timelineToEvents, timelineFromEvents, finalizeTimeline } = await load("premiumTimeline");
const { checkScript, scriptToSegments, writeCheckedScript, writerPrompt, craftGuidanceEnabled } = await load("premiumWriter");
const { listenVerdict, mustCallsFrom } = await load("premiumListen");

const moment = (atSeconds, kind, extra = {}) =>
  ({ atSeconds, kind, description: kind, starInvolved: false, importance: kind === "goal" ? 3 : 1, confidence: 0.95, ...extra });
const response = (moments, star = { found: true, howRecognised: "blue 7", confidence: 0.9 }) =>
  ({ isFootball: true, story: "A lovely move.", star, moments });
const timelineFor = (moments, opts = {}) => buildTimeline({
  response: response(moments, opts.star), durationSeconds: opts.duration ?? 20,
  focusMode: opts.focusMode ?? "player", playerName: opts.playerName === undefined ? "Mandy" : opts.playerName,
  teamName: opts.teamName ?? "Rangers",
});
const line = (startSeconds, text, energy = "building") => ({ startSeconds, text, energy, calls: null });

test("premium is on by default; legacy is the rollback", () => {
  delete process.env.COMMENTARY_MODE;
  assert.equal(simpleCommentaryEnabled(), true);
  process.env.COMMENTARY_MODE = "legacy";
  assert.equal(simpleCommentaryEnabled(), false);
  delete process.env.COMMENTARY_MODE;
});

// ---------- SEE: one simple brief; Gemini's judgement is trusted

test("the brief is simple, and blank optional fields are simply left out", () => {
  const blank = seePrompt({ durationSeconds: 20, focusMode: "player", playerName: "Mandy", teamName: "Rangers",
    playerRole: "unspecified", playerCue: null, focusNote: null });
  assert.match(blank, /Someone has paid/);
  assert.doesNotMatch(blank, /Position:|How to spot them:|What to highlight:/);
  const full = seePrompt({ durationSeconds: 20, focusMode: "player", playerName: "Mandy", teamName: "Rangers",
    playerRole: "goalkeeper", playerCue: "number 1, green top", focusNote: "the save" });
  assert.match(full, /Position: goalkeeper\. How to spot them: "number 1, green top"\. What to highlight: "the save"\./);
});

test("a goal Gemini is sure about is a confirmed goal and must be called", () => {
  const { timeline, unsureGoalTimes } = timelineFor([moment(3, "dribble"), moment(17.5, "goal", { starInvolved: true })]);
  assert.deepEqual(unsureGoalTimes, []);
  assert.equal(timeline.goalIds.length, 1);
  assert.equal(timeline.moments.find(m => m.id === timeline.goalIds[0]).required, true);
});

test("an unsure goal gets one second look: confirmed → goal; otherwise no goal is announced", () => {
  const first = timelineFor([moment(12, "goal", { confidence: 0.6 })]);
  assert.deepEqual(first.unsureGoalTimes, [12]);
  assert.deepEqual(first.timeline.goalIds, [], "not a goal until confirmed");
  const confirmed = applyGoalCheck(first.timeline, 12, { goal: true, atSeconds: 12.2, confidence: 0.9 });
  assert.equal(confirmed.goalIds.length, 1);
  assert.equal(confirmed.moments.find(m => m.kind === "goal").atSeconds, 12.2);
  const again = timelineFor([moment(12, "goal", { confidence: 0.6 })]);
  for (const verdict of [null, { goal: false, atSeconds: 12, confidence: 0.9 }, { goal: true, atSeconds: 12, confidence: 0.5 }]) {
    assert.deepEqual(applyGoalCheck(again.timeline, 12, verdict).goalIds, []);
  }
});

for (const [role, kind] of [["goalkeeper", "save"], ["defender", "tackle"], ["midfielder", "through_ball"]]) {
  test(`spotlight: the ${role}'s ${kind} is the star's moment, even when someone else scores`, () => {
    const { timeline } = timelineFor([
      moment(2, "pass"), moment(6, kind, { starInvolved: true, importance: 3 }), moment(9, "goal"),
    ]);
    assert.equal(timeline.moments.find(m => m.id === timeline.starMomentId).kind, kind);
    assert.equal(timeline.goalIds.length, 1, "the goal is still called");
  });
}

test("team focus: the decisive moment is the climax", () => {
  const { timeline } = timelineFor([moment(2, "pass"), moment(8, "goal")], { focusMode: "team", playerName: null });
  assert.equal(timeline.moments.find(m => m.id === timeline.starMomentId).kind, "goal");
});

test("identity unresolved: the name is a dedication, never credited with an action", () => {
  const { timeline } = timelineFor([moment(6, "save", { importance: 3 })], { star: { found: false, howRecognised: "", confidence: 0 } });
  assert.match(writerPrompt({ timeline, durationSeconds: 20, personality: "epic", language: "en", voiceId: "x" }),
    /dedicate the big moment to them by name/);
});

test("the timeline is stored on the job and reloads identically", () => {
  const { timeline } = timelineFor([moment(2, "dribble", { starInvolved: true, importance: 2 }), moment(17.5, "goal", { starInvolved: true })]);
  const reloaded = timelineFromEvents(timelineToEvents(timeline), { focusMode: "player", playerName: "Mandy", teamName: "Rangers" });
  assert.deepEqual(reloaded.goalIds, timeline.goalIds);
  assert.equal(reloaded.starMomentId, timeline.starMomentId);
  assert.equal(reloaded.story, timeline.story);
  assert.deepEqual(goalTimesFromEvents(timelineToEvents(timeline)), [17.5]);
});

// ---------- WRITE and its small safety net

const goalTimeline = () => timelineFor([moment(2, "dribble", { starInvolved: true, importance: 2 }), moment(17.5, "goal", { starInvolved: true })]).timeline;

test("the real failure is caught: build-up but no goal call", () => {
  const issues = checkScript({ lines: [line(0.3, "Rangers on the move, Mandy picks it up"), line(3, "threads it across the face of goal")], crowd: [] },
    goalTimeline(), 20.94, "en");
  assert(issues.some(i => /goal at 17.50s must get a real goal call/.test(i)), issues.join("\n"));
});

test("a great script passes", () => {
  assert.deepEqual(checkScript({ lines: [
    line(0.3, "Rangers on the move, and here's Mandy"), line(3, "past one, past two"),
    line(17.5, "GOAL! GOAL! GOAL! Mandy, you beauty!", "peak"),
  ], crowd: [] }, goalTimeline(), 20.94, "en"), []);
});

test("no confirmed goal: shouting goal is caught", () => {
  const { timeline } = timelineFor([moment(6, "save", { starInvolved: true, importance: 3 })]);
  const issues = checkScript({ lines: [line(0.3, "Rangers"), line(6, "Mandy! GOAL! It is in!")], crowd: [] }, timeline, 12, "en");
  assert(issues.some(i => /no confirmed goal/.test(i)));
});

test("writer: one script; a miss is rewritten once with the reasons; still failing → not delivered", async () => {
  const bad = { lines: [line(0.3, "Rangers, Mandy on the ball"), line(3, "across the face of goal")], crowd: [] };
  const good = { lines: [line(0.3, "Rangers, Mandy on the ball"), line(17.5, "GOAL! GOAL! GOAL! Mandy!", "peak")], crowd: [] };
  const prompts = [];
  const script = await writeCheckedScript({ timeline: goalTimeline(), durationSeconds: 20.94, personality: "epic", language: "en", voiceId: "x",
    write: async prompt => { prompts.push(prompt); return prompt.includes("Rewrite it because") ? good : bad; } });
  assert.deepEqual(script, good);
  assert.equal(prompts.length, 2, "one draft, one rewrite");
  await assert.rejects(writeCheckedScript({ timeline: goalTimeline(), durationSeconds: 20.94, personality: "epic", language: "en", voiceId: "x",
    write: async () => bad }), /PREMIUM_SCRIPT_CHECK_FAILED/);
});

test("essential lines carry their moment; the goal line carries the roar; tags never reach the voice", () => {
  const segments = scriptToSegments({ lines: [line(0.3, "Rangers, Mandy"), line(17.6, "GOAL! Mandy!", "peak")],
    crowd: [{ atSeconds: 1, kind: "swell" }] }, goalTimeline(), 20.94, "en");
  assert.match(segments[1].delivery, /must=m2:goal@17\.50/);
  assert.match(segments[1].delivery, /crowd=roar@-0\.1/);
  assert.equal(voiceDelivery(segments[1].delivery), "explosive");
  assert.deepEqual(mustCallsFrom(segments).map(c => [c.kind, c.atSeconds]), [["goal", 17.5]]);
});

// ---------- VOICE: the goal word on its moment

const seg = (startSeconds, text, must) => ({ startSeconds, spokenText: text, targetDurationSeconds: 1,
  delivery: must ? `explosive; must=${must}` : "steady" });

test("the goal WORD (not its sentence) must be heard just after the ball crosses the line", () => {
  const goal = seg(17, "And he shoots — GOAL!", "m2:goal@17.50");
  const ok = { path: "x", startSeconds: 16.8, segment: goal, speechAt: 16.9, goalWordAt: 17.6 };
  assert.deepEqual(essentialProblems([goal], [ok]), []);
  assert.equal(essentialProblems([goal], [{ ...ok, goalWordAt: 17.3 }]).length, 1, "never before the crossing");
  assert.equal(essentialProblems([goal], [{ ...ok, goalWordAt: 18.2 }]).length, 1, "not too late");
  assert.equal(essentialProblems([goal], []).length, 1, "never missing");
});

test("line-by-line placement locks the goal word to the crossing; build-up waits or is left out", () => {
  const placed = placeLines([
    { segment: seg(0, "a"), duration: 2.4, path: "a", speechOffset: 0.05 },
    { segment: seg(3.5, "b"), duration: 3, path: "b", speechOffset: 0.05 },
    { segment: seg(4, "and it's in — GOAL!", "m1:goal@5.00"), duration: 2, path: "c", speechOffset: 0.05, goalWordOffset: 0.9 },
  ], 10);
  const goal = placed.find(p => p.index === 2);
  assert(Math.abs(goal.startSeconds + 0.9 - 5.1) < 0.001, "goal word at 5.1s");
  assert.deepEqual(placed.map(p => p.index), [0, 2]);
  assert.throws(() => placeLines([{ segment: seg(8, "GOAL!", "m1:goal@9.00"), duration: 4, path: "x", speechOffset: 0, goalWordOffset: 0 }], 10),
    /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/);
});

const alignmentFor = text => { const characters = [...text]; return { characters,
  character_start_times_seconds: characters.map((_, i) => 0.05 + i * 0.05), character_end_times_seconds: characters.map((_, i) => 0.1 + i * 0.05) }; };
const voiceInput = (segments, overrides = {}) => ({ focusMode: "team", playerName: null, teamName: null,
  segments, events: [], clipDuration: 12, workDir: temp, voiceId: "SOYHLrjzK2X1ezoPC6cr", personality: "epic", language: "en",
  synthesize: async ({ text }) => ({ audio: Buffer.from(text), alignment: alignmentFor(text) }),
  probeDuration: async () => 1, changeTempo: async () => {}, measureLoudness: async () => -12, ...overrides });

test("customers: line by line; a clean result is used as it is (one generation, no rewrite)", async () => {
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  let rewrites = 0, oneTakes = 0;
  const reports = [];
  const result = await performCommentary(voiceInput([seg(0.3, "Rangers on the attack"), goal], {
    onReport: r => reports.push(r),
    rewrite: async () => { rewrites++; return []; }, oneTake: async () => { oneTakes++; return null; } }));
  assert.equal(rewrites, 0);
  assert.equal(oneTakes, 0, "one take is never used for customers");
  assert.equal(result.tracks.length, 2);
  assert(result.tracks.every(t => t.maxVolumeDb > -45));
  const goalTrack = result.tracks.find(t => /GOAL/.test(t.segment.spokenText));
  assert(goalTrack.goalWordAt >= 5 && goalTrack.goalWordAt <= 5.5);
  const evidence = reports.find(r => r.stage === "voice").placedAudioTiming;
  assert.equal(evidence.essentialCalls.length, 1);
  assert.equal(evidence.essentialCalls[0].goalWordAtSeconds, goalTrack.goalWordAt);
  assert.equal(evidence.essentialCalls[0].trackStartSeconds, goalTrack.startSeconds);
  assert.equal(evidence.essentialCalls[0].durationSeconds, goalTrack.segment.targetDurationSeconds);
});

test("silence guard: a silent recording never counts as speech; a silent goal → one rewrite with this voice's pace → voiced again", async () => {
  process.env.GOAL_LINE_TAKES = "1"; // one take, so the silent goal can't be rescued by a second one
  after(() => { delete process.env.GOAL_LINE_TAKES; });
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  let generation = 0;
  const notes = [];
  const reports = [];
  const result = await performCommentary(voiceInput([goal], {
    synthesize: async ({ text }) => { generation++; return { audio: Buffer.from(text), alignment: alignmentFor(text) }; },
    measureLoudness: async () => (generation === 1 ? -91 : -12),
    rewrite: async (_previous, reasons) => { notes.push(...reasons); return [goal]; },
    onReport: r => reports.push(r) }));
  assert.equal(result.tracks.length, 1);
  assert.equal(reports[0].audible, 0);
  assert.equal(reports[0].silent.length, 1, "the silent take is reported as silent, not as spoken");
  assert.equal(reports[0].placedAudioTiming.essentialCalls[0].placed, false);
  assert.equal(reports[0].placedAudioTiming.essentialCalls[0].goalWordOffsetSeconds, null);
  assert.equal(reports[1].placedAudioTiming.essentialCalls[0].placed, true);
  assert(notes.some(n => /did not fit/.test(n)));
  assert(notes.some(n => /about 1\.63 words per second/.test(n)), "the rewrite gets this voice's own pace");
});

test("still no audible goal after the rewrite → the clip is not delivered", async () => {
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  await assert.rejects(performCommentary(voiceInput([goal], {
    measureLoudness: async () => -91, rewrite: async () => [goal] })), /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/);
});

test("comparison path only: voicePath one-take uses the repaired take", async () => {
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  const result = await performCommentary(voiceInput([goal], { voicePath: "one-take",
    oneTake: async () => [{ path: "take", startSeconds: 4.98, segment: goal, speechAt: 5.1, goalWordAt: 5.1, maxVolumeDb: -10 }] }));
  assert.equal(result.tracks[0].path, "take");
});

// ---------- CROWD

test("the goal roar comes from the confirmed goal and can never be lost; clashing cues are skipped", () => {
  const tracks = [
    { startSeconds: 0.3, segment: { delivery: "urgent rising; crowd=swell@1" } },
    { startSeconds: 17.5, segment: { delivery: "explosive; crowd=applause@0.5; crowd=roar@0" } },
  ];
  const cues = crowdCuesFromTracks(tracks, 20.94, [17.5]);
  assert.deepEqual(cues.map(c => c.kind), ["swell", "roar"], "without real line lengths, no crowd-only roar is placed");
  assert.deepEqual(crowdCuesFromTracks(tracks, 20.94, []).map(c => c.kind), ["swell", "cheer", "applause"],
    "no sustained roar without a confirmed goal: the writer's roar is a short cheer");
  const cheer = crowdCuesFromTracks(tracks, 20.94, []).find(c => c.kind === "cheer");
  assert.equal(cheer.startSeconds, 17.5); assert(cheer.durationSeconds <= 2.5 && cheer.gain < 1);
  assert.deepEqual(launchCrowdCues(tracks, 20.94, [17.5]).map(c => c.kind), ["swell", "roar"], "launch mix kept for comparison");
});

// ---------- Quality pass: the crowd follows the football

test("goal: one sustained roar from the instant it goes in, played once, never restarted", () => {
  const tracks = [
    { startSeconds: 0.4, durationSeconds: 3, segment: { delivery: "building; crowd=swell@2.5" } },
    { startSeconds: 9.1, goalWordAt: 9.3, durationSeconds: 1.9, segment: { delivery: "CONFIRMED_GOAL_CALL; crowd=roar@0" } },
    { startSeconds: 12.6, durationSeconds: 2.5, segment: { delivery: "proud payoff; crowd=applause@1" } },
  ];
  const cues = crowdCuesFromTracks(tracks, 18, [9.2]);
  const roars = cues.filter(c => c.kind === "roar");
  assert.equal(roars.length, 1, "one roar per goal");
  assert.equal(roars[0].startSeconds, 9.2, "on the confirmed goal");
  assert(roars[0].durationSeconds >= 8 && roars[0].durationSeconds <= 9, "sustained through the call, the pause and the payoff");
  assert.equal(roars[0].gain, 1);
  assert.equal(cues.filter(c => c.kind === "applause" && c.startSeconds > 9).length, 0, "nothing stacked on the roar");
  // Near the end of the clip the roar simply stops with it.
  const late = crowdCuesFromTracks(tracks, 12, [9.2]).find(c => c.kind === "roar");
  assert(Math.abs(late.durationSeconds - 2.8) < 1e-9);
  // Two goals far apart: one roar each.
  assert.equal(crowdCuesFromTracks(tracks, 30, [5, 20]).filter(c => c.kind === "roar").length, 2);
});

test("confirmed non-goal key moments get a short cheer from the analysis timestamps; goals keep their roar", () => {
  const tracks = [{ startSeconds: 2, durationSeconds: 2, segment: { delivery: "building; crowd=applause@4.2" } }];
  const cues = crowdCuesFromTracks(tracks, 20, [15], [6, 14.5]);
  const cheers = cues.filter(c => c.kind === "cheer");
  assert.deepEqual(cheers.map(c => c.startSeconds), [6], "the save gets a cheer; the one beside the goal doesn't");
  assert(cheers[0].durationSeconds <= 2.5);
  assert(!cheers[0].unducked, "a cheer stays under the voice");
  assert.equal(cues.filter(c => c.kind === "applause").length, 0, "no stacking on the same moment");
  assert.equal(crowdCuesFromTracks(tracks, 20, [], []).filter(c => c.kind === "cheer").length, 0,
    "nothing inferred from the script's words");
});

test("key moments come from confident analysis only: the star's climax and top moments a crowd cheers", () => {
  const { timeline } = timelineFor([
    moment(3, "pass", { importance: 3 }),
    moment(6, "save", { starInvolved: true, importance: 2 }),
    moment(9, "near_miss", { importance: 3 }),
    moment(12, "tackle", { importance: 3, confidence: 0.4 }),
    moment(15, "goal"),
    moment(16, "celebration", { importance: 3 }),
  ]);
  const events = timelineToEvents(timeline);
  assert.deepEqual(keyMomentTimesFromEvents(events, { focusMode: "player", playerName: "Mandy", teamName: "Rangers" }), [6]);
});

test("writer craft guidance is guidance in the prompt, on by default, and can be switched off for comparison", () => {
  const { timeline } = timelineFor([moment(5, "goal", { starInvolved: true })]);
  const prompt = (env) => {
    const saved = process.env.WRITER_CRAFT_GUIDANCE;
    if (env === undefined) delete process.env.WRITER_CRAFT_GUIDANCE; else process.env.WRITER_CRAFT_GUIDANCE = env;
    try { return writerPrompt({ timeline, durationSeconds: 12, personality: "epic", language: "en", voiceId: "v1" }); }
    finally { if (saved === undefined) delete process.env.WRITER_CRAFT_GUIDANCE; else process.env.WRITER_CRAFT_GUIDANCE = saved; }
  };
  assert.equal(craftGuidanceEnabled({}), true);
  assert.match(prompt(), /Names are precious/);
  assert.match(prompt(), /give the stadium its beat/);
  assert.doesNotMatch(prompt("off"), /Names are precious|stadium its beat/);
  // Guidance only: a script that says the name often still passes the checks.
  const often = { lines: [line(0.3, "Mandy, Mandy, Mandy on the ball for Rangers"), line(5, "GOAL! GOAL! Mandy!", "peak")], crowd: [] };
  const checked = checkScript({ ...often, lines: often.lines.map((l, i) => i === 1 ? { ...l, calls: timeline.goalIds[0] } : l) }, timeline, 12, "en");
  assert.equal(checked.filter(i => /Mandy|name/i.test(i)).length, 0, JSON.stringify(checked));
});

// ---------- FINAL CHECK on the delivered file

test("final check: essential calls heard in their windows, no early goal, right player, voice clear", () => {
  const calls = [{ id: "m2", kind: "goal", atSeconds: 17.5, text: "GOAL!" }, { id: "m1", kind: "save", atSeconds: 6, text: "What a save!" }];
  const ok = { transcript: "", mustCalls: [{ id: "m2", heardClearly: true, heardAtSeconds: 17.7 }, { id: "m1", heardClearly: true, heardAtSeconds: 6.2 }],
    goalWordHeardAtSeconds: [17.7], wordsCutOff: false, voiceBuriedByCrowd: false, wrongPlayerCredited: false, contradictsPlay: false, notes: "" };
  assert.equal(listenVerdict(ok, calls).pass, true);
  assert.equal(listenVerdict({ ...ok, goalWordHeardAtSeconds: [12, 17.7] }, calls).pass, false, "goal shouted early");
  assert.equal(listenVerdict({ ...ok, mustCalls: ok.mustCalls.slice(1) }, calls).pass, false, "goal call not heard");
  assert.equal(listenVerdict({ ...ok, wrongPlayerCredited: true }, calls).pass, false);
  assert.equal(listenVerdict({ ...ok, voiceBuriedByCrowd: true }, calls).pass, false);
});

// ---------- Locked fixes after pilot 2

test("Arabic: common goal-cry spellings count; a fragment inside another word never does", () => {
  const t = timelineFor([moment(5, "goal", { starInvolved: true })], { playerName: "سامي", teamName: "Real Madrid" }).timeline;
  for (const cry of ["جووووول!", "قووووول!", "غووووول!", "غول!", "هدددف!"]) {
    assert.deepEqual(checkScript({ lines: [line(0.3, "Real Madrid يهاجم"), line(5, `${cry} سامي!`, "peak")], crowd: [] }, t, 9, "ar"), [], cry);
  }
  const fragment = checkScript({ lines: [line(0.3, "Real Madrid يهاجم"), line(5, "يقول المعلق سامي!", "peak")], crowd: [] }, t, 9, "ar");
  assert(fragment.some(i => /must get a real goal call/.test(i)), "يقول is not a goal call");
});

test("names stay exactly as the customer typed them (writer instruction)", () => {
  const { timeline } = timelineFor([moment(5, "goal")], { teamName: "Real Madrid" });
  assert.match(writerPrompt({ timeline, durationSeconds: 9, personality: "epic", language: "ar", voiceId: "x" }),
    /exactly as the customer typed them, in their original letters/);
});

test("fit is decided by the real recording: a word-count estimate never rejects a near-fit, only an absurd line", () => {
  const { timeline } = timelineFor([moment(17, "goal")], { playerName: null, focusMode: "team", teamName: "Real Madrid" });
  // Rafa (English ~1.48 w/s): 3.84s left after the goal. A full call goes to the voice stage to be measured.
  const near = { lines: [line(0.3, "Real Madrid on the move"), line(17, "Goooal! Real Madrid! Magnificent! What a goal that is!", "peak")], crowd: [] };
  assert.equal(checkScript(near, timeline, 20.94, "en", "pPBsFdVmaF5YyUFXSyiK").filter(i => /words but only/.test(i)).length, 0);
  // Absurdly long for its gap: caught before wasting a recording.
  const absurd = { lines: [line(0.3, "Real Madrid on the move"), line(17, "Goooal! Real Madrid! " + "what a goal this is from them ".repeat(5), "peak")], crowd: [] };
  assert(checkScript(absurd, timeline, 20.94, "en", "pPBsFdVmaF5YyUFXSyiK").some(i => /words but only/.test(i)));
});

test("reference case: Spanish late goal '¡GOOOL, real madrid!' with 2.2 s before the next line is no longer rejected", () => {
  const { timeline } = timelineFor([moment(17.5, "goal")], { playerName: null, focusMode: "team", teamName: "Real Madrid", duration: 22 });
  const script = { lines: [line(0.3, "Real Madrid sale con el balón"), line(17.6, "¡GOOOL, real madrid!", "peak"), line(19.8, "¡Sinfonía!", "peak")], crowd: [] };
  const issues = checkScript(script, timeline, 22, "es", "SxQeHbQflWybAz4UUcEn");
  assert.equal(issues.filter(i => /words but only/.test(i)).length, 0, issues.join("\n"));
});

test("placement failure: the rewrite still gets every line's real duration and the time available", async () => {
  const goal = seg(17, "Goooal! Real Madrid! Magnificent!", "m1:goal@17.00");
  const notes = [];
  await assert.rejects(performCommentary(voiceInput([seg(0.3, "Real Madrid build"), goal], {
    clipDuration: 20.94, probeDuration: async f => (/line-1/.test(f) ? 6.2 : 1),
    rewrite: async (_p, reasons) => { notes.push(...reasons); return [seg(0.3, "Real Madrid build"), goal]; } })),
  /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/);
  assert(notes.some(n => /"Goooal! Real Madrid! Magnificent!" took 6\.20s when spoken; it has 3\.89s available before the clip ends/.test(n)), notes.join("\n"));
});

test("a supplied name that only appeared in a dropped line sends the clip to the rewrite", async () => {
  const goal = seg(5, "GOAL! Mandy!", "m1:goal@5.00");
  const payoff = seg(11.5, "Southall Rangers' hero!");
  const notes = [];
  await performCommentary(voiceInput([goal, payoff], { playerName: "Mandy", teamName: "Southall Rangers", focusMode: "player",
    clipDuration: 12, probeDuration: async f => (/line-1/.test(f) ? 3 : 1),
    rewrite: async (_p, reasons) => { notes.push(...reasons); return [seg(0.3, "Southall Rangers on the attack"), goal]; } }));
  assert(notes.some(n => /"Southall Rangers" is not in any line that fits/.test(n)), notes.join("\n"));
});

test("final check: each supplied name must be heard (any pronunciation)", () => {
  const ok = { transcript: "", mustCalls: [], goalWordHeardAtSeconds: [], wordsCutOff: false, voiceBuriedByCrowd: false,
    wrongPlayerCredited: false, contradictsPlay: false, notes: "", namesHeard: [{ name: "Real Madrid", heard: true }] };
  assert.equal(listenVerdict(ok, [], ["Real Madrid"]).pass, true);
  assert.deepEqual(listenVerdict({ ...ok, namesHeard: [] }, [], ["Real Madrid"]).problems, ['name "Real Madrid" not heard']);
});

test("rejected scripts are saved in the report for diagnosis", async () => {
  const reports = [];
  await assert.rejects(writeCheckedScript({ timeline: goalTimeline(), durationSeconds: 20.94, personality: "epic", language: "en", voiceId: "x",
    write: async () => ({ lines: [line(0.3, "Rangers, Mandy on the ball")], crowd: [] }), onReport: r => reports.push(r) }));
  assert(reports.every(r => r.rejectedScript?.lines?.length === 1));
});

test("REGRESSION (pilot 3): the rejected Arabic script with غووووول! now passes", () => {
  const t = timelineFor([moment(17, "goal")], { focusMode: "team", playerName: null, teamName: "real madrid" }).timeline;
  const script = { crowd: [], lines: [
    { startSeconds: 0.4, text: "الحارس يبدأ من الخلف بهدوء... وreal madrid تبني اللعب!", energy: "calm", calls: null },
    { startSeconds: 5.6, text: "لمسة ذكية تتخطى الضغط!", energy: "building", calls: null },
    { startSeconds: 8.3, text: "تمريرة تلو تمريرة، والملعب يشتعل!", energy: "building", calls: null },
    { startSeconds: 13.4, text: "الجناح يتخطى مدافعاً!", energy: "building", calls: null },
    { startSeconds: 15.4, text: "عرضية أرضية!", energy: "peak", calls: null },
    { startSeconds: 17, text: "غووووول! real madrid!", energy: "peak", calls: "m5" },
    { startSeconds: 19.5, text: "لوحة جماعية!", energy: "peak", calls: null },
  ] };
  const issues = checkScript(script, t, 20.94, "ar", "68ZJvgd1Npt0M123CuRa");
  assert(!issues.some(i => /goal call/.test(i)), issues.join("\n"));
});

test("goal line: two takes, the better one kept by documented checks (a silent take never wins)", async () => {
  const { chooseGoalTake } = premium;
  const take = (extra) => ({ path: "x", duration: 1.5, maxVolumeDb: -8, speechOffset: 0.05, goalWordOffset: 0.2, ...extra });
  // 1. audible with the goal word beats a silent take or one without the word
  assert.equal(chooseGoalTake([take({ maxVolumeDb: -91 }), take()], 5, 9).index, 1);
  assert.equal(chooseGoalTake([take({ goalWordOffset: undefined }), take()], 5, 9).index, 1);
  // 2. fitting its slot at normal speed beats one that would need speeding up
  assert.equal(chooseGoalTake([take({ duration: 4.5 }), take()], 5, 7).index, 1);
  // 3. the goal word sooner, 4. then more energy
  assert.equal(chooseGoalTake([take({ goalWordOffset: 0.6 }), take({ goalWordOffset: 0.2 })], 5, 9).index, 1);
  assert.equal(chooseGoalTake([take({ maxVolumeDb: -10 }), take({ maxVolumeDb: -6 })], 5, 9).index, 1);
  assert.equal(chooseGoalTake([take(), take()], 5, 9).reasons.length, 2, "both takes explained in the report");

  // In the voice stage: a silent first take is rescued by the second, with the choice reported.
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  let calls = 0;
  const reports = [];
  const result = await performCommentary(voiceInput([goal], {
    synthesize: async ({ text }) => { calls++; return { audio: Buffer.from(text), alignment: alignmentFor(text) }; },
    measureLoudness: async () => (calls === 1 ? -91 : -12),
    rewrite: async () => { throw new Error("no rewrite expected"); },
    onReport: r => reports.push(r) }));
  assert.equal(calls, 2, "the goal line was voiced twice");
  assert.equal(result.tracks.length, 1);
  const choice = reports.find(r => r.stage === "goal-line-takes");
  assert.equal(choice.chosenTake, 2);
});

test("the writer directs its own voice: tags reach the performance; a goal call never goes quiet", async () => {
  const { performanceTags } = await load("broadcastAudio");
  assert.deepEqual(performanceTags({ personality: "epic", delivery: "steady; voice=whispers" }), ["[whispers]"]);
  assert.deepEqual(performanceTags({ personality: "epic", delivery: "explosive; voice=whispers; must=m1:goal@5.00 CONFIRMED_GOAL_CALL" }),
    ["[excited]", "[whispers]"], "a goal call keeps its energy");
  assert.deepEqual(performanceTags({ personality: "professional", delivery: "urgent rising" }), ["[excited]"], "no direction: as launched");
  assert.deepEqual(performanceTags({ personality: "epic", delivery: "steady; voice=gasps+in awe" }), ["[gasps]", "[in awe]"], "any short direction reaches the voice");
  assert.deepEqual(performanceTags({ personality: "epic", delivery: "steady; voice=breathless" }), ["[breathless]"]);
  const { timeline } = timelineFor([moment(5, "goal", { starInvolved: true })]);
  const script = { lines: [{ ...line(0.3, "Mandy for Rangers, quiet now"), voice: ["Whispers", "[made-up]"] },
    { ...line(5, "GOAL! Mandy!", "peak"), calls: timeline.goalIds[0] }], crowd: [] };
  const segments = scriptToSegments(script, timeline, 12, "en");
  assert.match(segments[0].delivery, /; voice=whispers\+made-up$/, "any short direction passes to the voice");
  assert.doesNotMatch(segments[1].delivery, /voice=/);
});

// ---------- The briefs: two elite commentators and a blind judge

const sheetInput = (extra = {}) => ({ focusMode: "player", playerName: "Rafa", teamName: "Rangers", playerRole: null,
  playerCue: null, focusNote: null, personality: "epic", language: "en", voiceId: "SxQeHbQflWybAz4UUcEn", durationSeconds: 24, ...extra });

test("the signed-off briefs: team sheet shows only what was given; watching sees no persona; personas reach the writers and the judge", async () => {
  const { teamSheet, watchBrief, callBrief, judgeBrief } = await load("commentaryBriefs");
  const bare = teamSheet(sheetInput());
  assert.match(bare, /Focus: Player spotlight, Rafa\. This clip was chosen because of what Rafa does in it\./);
  assert.match(bare, /Club: Rangers/);
  assert.doesNotMatch(bare, /Position|How to spot|undefined|null/);
  assert.match(bare, /They didn't say\. Find the moment yourself\./);
  const full = teamSheet(sheetInput({ playerRole: "goalkeeper", playerCue: "yellow gloves", focusNote: "the double save" }));
  assert.match(full, /Position: goalkeeper/);
  assert.match(full, /How to spot them: yellow gloves/);
  assert.match(full, /What they want celebrated: the double save/);
  assert.match(teamSheet(sheetInput({ focusMode: "team", playerName: null })), /Whole team: the whole side is the story/);
  for (const p of ["professional", "epic", "hilarious", "savage"]) {
    const watching = watchBrief(sheetInput({ personality: p }));
    assert.match(watching, /WHAT WE ARE: Star Player Studio/);
    assert.doesNotMatch(watching, /Persona|Language:|Voice:|Classic|Big Moment|Playful|Bold/, "watching sees no persona");
  }
  const { timeline } = timelineFor([moment(1.5, "through_ball", { starInvolved: true, importance: 3 }), moment(9, "goal")], { playerName: "Rafa" });
  const call = callBrief({ ...sheetInput({ personality: "hilarious" }), timeline, author: "partner", telling: "the description" });
  assert.match(call, /you've been given Playful/);
  assert.match(call, /beyond even Peter Drury's poetry/);
  assert.match(call, /this is Rafa's moment/);
  assert.match(call, /key moments at 1\.5s \(through ball\), 9\.0s \(goal\)/);
  assert.match(call, /Your partner watched it and described it to you:\nthe description/);
  const judging = judgeBrief({ ...sheetInput({ personality: "savage" }), a: "x", b: "y" });
  assert.match(judging, /in the Bold persona and is true to what happened/);
  assert.match(judging, /"faultsA":\[\],"faultsB":\[\]/);
});

test("two commentators: both pass, Gemini judges blind twice with the order swapped; one fails, the other wins", async () => {
  const { execFileSync } = await import("node:child_process");
  const video = path.join(temp, "judge-clip.mp4");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=s=160x90:r=10:d=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  const { timeline } = timelineFor([moment(3, "through_ball", { starInvolved: true, importance: 3 }), moment(9, "goal")],
    { playerName: "Rafa", teamName: "Rangers", duration: 12 });
  const events = timelineToEvents({ ...timeline, telling: "Rafa threads a ground pass through the back line at 3s; the striker finishes low at 9s." });
  const script = (who) => ({ lines: [
    { startSeconds: 0.3, text: `${who}: Rangers building`, energy: "building" },
    { startSeconds: 3, text: "Rafa, through it goes along the ground for Rangers", energy: "building" },
    { startSeconds: 9, text: "GOAL! What a goal!", energy: "peak" }], crowd: [] });
  const prompts = { gemini: [], claude: [] };
  globalThis.__claude = async (request) => { prompts.claude.push(request.messages[0].content);
    return { content: [{ type: "text", text: JSON.stringify(script("Claude")) }], usage: { input_tokens: 1, output_tokens: 1 } }; };
  const judgeVotes = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.gemini.push(prompt);
    if (/two commentaries of it, A and B/.test(prompt)) {
      // The judge prefers Claude's commentary wherever it sits.
      const claudeIsA = /COMMENTARY A:\n0\.3s  Claude/.test(prompt);
      judgeVotes.push(claudeIsA ? "A" : "B");
      return { text: JSON.stringify({ winner: claudeIsA ? "A" : "B", faultsA: [], faultsB: [], why: "fresher" }) };
    }
    return { text: JSON.stringify(script("Gemini")) };
  };
  const reports = [];
  const base = { focusMode: "player", playerName: "Rafa", teamName: "Rangers", events, durationSeconds: 12, personality: "hilarious",
    language: "en", voiceId: "SxQeHbQflWybAz4UUcEn", videoPath: video, workDir: temp, onReport: r => reports.push(r) };
  const segments = await premium.writeCommentary(base);
  assert.match(segments[0].spokenText, /^Claude/, "the judged winner is used");
  assert(segments.every(s => /; by=claude/.test(s.delivery)), "the winner is remembered for timing rewrites");
  assert.equal(judgeVotes.length, 2, "judged twice");
  assert.match(prompts.claude[0], /Rafa threads a ground pass/, "Claude writes from Gemini's telling");
  assert.match(prompts.claude[0], /you've been given Playful/);
  assert.equal(reports.find(r => r.stage === "judge").winner, "claude");
  assert.equal(premium.voiceDelivery(segments[0].delivery).includes("by="), false, "never reaches the voice");

  // A commentary the judge finds factual errors in never beats a clean one, even if preferred.
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (/two commentaries of it, A and B/.test(prompt)) {
      const claudeIsA = /COMMENTARY A:\n0\.3s  Claude/.test(prompt);
      return { text: JSON.stringify({ winner: claudeIsA ? "A" : "B", why: "funnier",
        faultsA: claudeIsA ? ["said loose ball"] : [], faultsB: claudeIsA ? [] : ["said loose ball"] }) };
    }
    return { text: JSON.stringify(script("Gemini")) };
  };
  globalThis.__claude = async () => ({ content: [{ type: "text", text: JSON.stringify(script("Claude")) }], usage: { input_tokens: 1, output_tokens: 1 } });
  const clean = await premium.writeCommentary(base);
  assert.match(clean[0].spokenText, /^Gemini/, "the factually clean commentary wins");

  // Claude's call fails its checks twice (no goal call): Gemini's passing call wins without a judge.
  globalThis.__claude = async () => ({ content: [{ type: "text", text: JSON.stringify({ lines: [{ startSeconds: 0.3, text: "Rangers", energy: "calm" }], crowd: [] }) }], usage: { input_tokens: 1, output_tokens: 1 } });
  judgeVotes.length = 0;
  const fallback = await premium.writeCommentary(base);
  assert.match(fallback[0].spokenText, /^Gemini/);
  assert.equal(judgeVotes.length, 0);
});

test("reference failures: a shot and a goal under a second apart are one moment; a name near the moment counts", () => {
  // Classic/Daniel: shot 5.8s, goal 6.6s, both locked before → impossible for any voice.
  const close = timelineFor([moment(0.8, "dribble", { starInvolved: true }), moment(5.8, "shot", { starInvolved: true, importance: 3 }), moment(6.6, "goal", { starInvolved: true })],
    { playerName: "Peter", duration: 12 }).timeline;
  const goal = close.moments.find(m => m.kind === "goal");
  assert.equal(close.starMomentId, goal.id, "the goal carries the star's moment");
  assert.equal(close.moments.filter(m => m.required).length, 1, "one locked moment, not two");
  const script = { lines: [line(0.8, "Peter strides into space for Rangers"), { ...line(6.6, "GOAL! Peter!", "peak") }], crowd: [] };
  assert.deepEqual(checkScript(script, close, 12, "en"), []);
  // Far apart (through ball at 1.5s, goal at 9s): still two moments.
  const apart = timelineFor([moment(1.5, "through_ball", { starInvolved: true, importance: 3 }), moment(9, "goal")], { playerName: "Peter", duration: 12 }).timeline;
  assert.equal(apart.moments.filter(m => m.required).length, 2);
  // Playful/Gemini: "Peter" 1.6 s before the star's moment is fine.
  const star = timelineFor([moment(6.2, "shot", { starInvolved: true, importance: 3 })], { playerName: "Peter", duration: 12 }).timeline;
  const named = { lines: [line(0.3, "Rangers on the move"), line(4.6, "Here's Peter"), line(6.2, "and he shoots, what a strike for Rangers")], crowd: [] };
  assert.equal(checkScript(named, star, 12, "en").filter(i => /Peter/.test(i)).length, 0);
});

// ---------- No silent decisions: a dropped or late line is told to the commentator, who refits it

test("a line with no room is never dropped silently: the commentator is told and refits; the relaxed pass keeps late lines", async () => {
  // Early goal at 2.8 s: the opening line (3.0 s long) can't finish before the locked goal call.
  const opening = seg(0.3, "He rounds the keeper with supreme composure,");
  const goal = seg(2.8, "and rolls it home! Goal!", "g1:goal@2.80");
  const payoff = seg(5.4, "Cool as you like, and he sets off for the supporters,");
  const notes = [];
  let rewrites = 0;
  const result = await premium.performCommentary(voiceInput([opening, goal, payoff], {
    clipDuration: 12, fitRewrites: 3, relaxedFinal: true, requireNames: false,
    probeDuration: async f => (/g1-line-0/.test(f) ? 3.0 : 1.2), // the original opening ran long; the trimmed one fits
    rewrite: async (_previous, reasons) => {
      rewrites++; notes.push(...reasons);
      // The commentator trims the opening and brings the cry forward so it fits before the goal call.
      return [seg(0.3, "Rounds the keeper,"), seg(2.8, "Goal! Rolls it home!", "g1:goal@2.80"), payoff];
    },
  }));
  assert.equal(rewrites, 1, "told once, fixed once");
  assert(notes.some(n => /"He rounds the keeper with supreme composure," was recorded but there was no room left for it/.test(n)), notes.join("\n"));
  assert.equal(result.tracks.length, 3, "every line is heard");
  assert.match(result.tracks[0].segment.spokenText, /^Rounds the keeper,/);
});

test("relaxed last pass: a late line is placed late rather than lost", () => {
  const seg2 = (at, text, must) => ({ startSeconds: at, targetDurationSeconds: 1, spokenText: text, delivery: `peak${must ? `; must=${must}` : ""}` });
  const measured = [
    { segment: seg2(0.3, "a long opening line that runs on"), path: "a", duration: 4.0, speechOffset: 0.1 },
    { segment: seg2(2.0, "second line"), path: "b", duration: 1.0, speechOffset: 0.1 },
    { segment: seg2(9.0, "GOAL!", "g1:goal@9.00"), path: "c", duration: 1.0, speechOffset: 0.1, goalWordOffset: 0.1 },
  ];
  assert.equal(premium.placeLines(measured, 12).length, 2, "strict pass leaves the late second line out (and reports it)");
  const relaxed = premium.placeLines(measured, 12, true);
  assert.equal(relaxed.length, 3, "relaxed pass keeps it");
  assert(relaxed[1].startSeconds > 2.0, "placed late, not dropped");
});
