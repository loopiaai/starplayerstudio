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
  "@workspace/integrations-gemini-ai": "export const ai = {};",
  "@workspace/integrations-anthropic-ai": "export const anthropic = {};",
};
await build({
  entryPoints: ["simpleCommentary", "premiumTimeline", "premiumWriter", "premiumListen"]
    .map(n => path.resolve(import.meta.dirname, `../src/lib/${n}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-(gemini|anthropic)-ai$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
  } }],
});
const load = n => import(pathToFileURL(path.join(temp, `${n}.js`)));
const premium = await load("simpleCommentary");
const { simpleCommentaryEnabled, placeLines, crowdCuesFromTracks, voiceDelivery, essentialProblems, performCommentary, goalTimesFromEvents } = premium;
const { buildTimeline, applyGoalCheck, seePrompt, timelineToEvents, timelineFromEvents, finalizeTimeline } = await load("premiumTimeline");
const { checkScript, scriptToSegments, writeCheckedScript, writerPrompt } = await load("premiumWriter");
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

test("voice: a perfect one take is used as it is (one generation)", async () => {
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  let takes = 0;
  const result = await performCommentary({ focusMode: "team", playerName: null, teamName: "Rangers",
    segments: [goal], events: [], clipDuration: 9, workDir: temp, voiceId: "x", personality: "epic", language: "en",
    synthesize: async () => { throw new Error("no line-by-line"); },
    oneTake: async () => { takes++; return [{ path: "take", startSeconds: 4.98, segment: goal, speechAt: 5.1, goalWordAt: 5.1 }]; },
    rewrite: async () => { throw new Error("no rewrite"); },
    probeDuration: async () => 1, changeTempo: async () => {} });
  assert.equal(takes, 1);
  assert.equal(result.tracks[0].path, "take");
});

test("voice: lines left out of the take → one rewrite with the measured timings → a second take", async () => {
  const goal = seg(5, "GOAL!", "m1:goal@5.00");
  const rewritten = [seg(0.3, "short build"), goal];
  const notes = [];
  let takes = 0;
  const result = await performCommentary({ focusMode: "team", playerName: null, teamName: "Rangers",
    segments: [seg(0.3, "a very long build-up line"), goal], events: [], clipDuration: 9, workDir: temp, voiceId: "x",
    personality: "epic", language: "en", synthesize: async () => { throw new Error("no line-by-line"); },
    oneTake: async (segments, onPlan) => {
      takes++;
      if (takes === 1) { onPlan({ dropped: [0] }); return [{ path: "t1", startSeconds: 4.98, segment: goal, goalWordAt: 5.1 }]; }
      return segments.map((s, i) => ({ path: `t2-${i}`, startSeconds: s.startSeconds, segment: s, speechAt: s.startSeconds, goalWordAt: 5.1 }));
    },
    rewrite: async (_previous, reasons) => { notes.push(...reasons); return rewritten; },
    probeDuration: async () => 1, changeTempo: async () => {} });
  assert.equal(takes, 2);
  assert(notes.some(n => /did not fit/.test(n)));
  assert.equal(result.segments, rewritten);
});

test("voice: if neither take works, line by line; if the goal still can't land, the clip is not delivered", async () => {
  const goal = seg(8.5, "GOAL! What a strike, the keeper had no chance at all!", "m1:goal@8.50");
  const alignment = text => { const characters = [...text]; return { characters,
    character_start_times_seconds: characters.map((_, i) => 0.05 + i * 0.06), character_end_times_seconds: characters.map((_, i) => 0.11 + i * 0.06) }; };
  await assert.rejects(performCommentary({ focusMode: "team", playerName: null, teamName: "Rangers",
    segments: [goal], events: [], clipDuration: 10, workDir: temp, voiceId: "x", personality: "epic", language: "en",
    synthesize: async ({ text }) => ({ audio: Buffer.from("x"), alignment: alignment(text) }),
    oneTake: async () => null, rewrite: async () => [goal],
    probeDuration: async () => 4, changeTempo: async () => {} }), /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/);
});

// ---------- CROWD

test("the goal roar comes from the confirmed goal and can never be lost; clashing cues are skipped", () => {
  const tracks = [
    { startSeconds: 0.3, segment: { delivery: "urgent rising; crowd=swell@1" } },
    { startSeconds: 17.5, segment: { delivery: "explosive; crowd=applause@0.5; crowd=roar@0" } },
  ];
  const cues = crowdCuesFromTracks(tracks, 20.94, [17.5]);
  assert.deepEqual(cues.map(c => c.kind), ["swell", "roar"]);
  assert.deepEqual(crowdCuesFromTracks(tracks, 20.94, []).map(c => c.kind), ["swell", "applause"],
    "no roar without a confirmed goal, even if the writer asked for one");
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
