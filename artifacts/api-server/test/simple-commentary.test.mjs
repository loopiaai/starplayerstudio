import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

await mkdir(path.resolve(import.meta.dirname, "../.data"), { recursive: true });
const temp = await mkdtemp(path.resolve(import.meta.dirname, "../.data/premium-commentary-"));
after(() => rm(temp, { recursive: true, force: true }));
const stub = (name, contents) => ({ name, setup(b) {
  b.onResolve({ filter: new RegExp(`^${name.replace(/[/]/g, "\\/")}$`) }, () => ({ path: name, namespace: "stub" }));
  b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
} });
const stubs = {
  "@workspace/integrations-gemini-ai": "export const ai = {};",
  "@workspace/integrations-anthropic-ai": "export const anthropic = {};",
};
await build({
  entryPoints: ["simpleCommentary", "premiumTimeline", "premiumWriter", "premiumListen"].map(n => path.resolve(import.meta.dirname, `../src/lib/${n}.ts`)),
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
  plugins: Object.keys(stubs).map(name => stub(name)),
});
const load = n => import(pathToFileURL(path.join(temp, `${n}.js`)));
const { simpleCommentaryEnabled, placeLines, crowdCuesFromTracks, voiceDelivery, oneTakeKeepsMustCalls, voiceSimpleLines } = await load("simpleCommentary");
const { listenVerdict, mustCallsFrom } = await load("premiumListen");
const { buildSharedTimeline, disputedGoals, applyGoalCheck } = await load("premiumTimeline");
const { checkScript, scriptToSegments, writeCheckedScript, writerPrompt } = await load("premiumWriter");

const moment = (atSeconds, kind, extra = {}) =>
  ({ atSeconds, kind, description: kind, starInvolved: false, importance: kind === "goal" ? 3 : 1, confidence: 0.9, ...extra });
const story = (moments, star = { seen: true, description: "blue 7", confidence: 0.85 }) =>
  ({ story: "A lovely move.", star, moments });
const timelineFor = (moments, opts = {}) => buildSharedTimeline({
  response: story(moments, opts.star), events: opts.events ?? [], durationSeconds: opts.duration ?? 20,
  focusMode: opts.focusMode ?? "player", playerName: opts.playerName ?? "Mandy", teamName: opts.teamName ?? "Rangers",
});
const line = (startSeconds, text, energy = "building", calls = null) => ({ startSeconds, text, energy, calls });

test("premium is on by default; legacy only when explicitly requested", () => {
  delete process.env.COMMENTARY_MODE;
  assert.equal(simpleCommentaryEnabled(), true);
  process.env.COMMENTARY_MODE = "legacy";
  assert.equal(simpleCommentaryEnabled(), false);
  delete process.env.COMMENTARY_MODE;
});

// ---------- SEE: one shared timeline

test("a goal the frame analysis found is never lost, even if the video model missed it", () => {
  // The real failure: analysis saw a goal at 17.5s, the writer never called it.
  const t = timelineFor([moment(3, "dribble", { starInvolved: true, importance: 2 })], {
    events: [{ kind: "goal", timestampSeconds: 17.5, description: "ball in net", confidence: 0.9 }],
  });
  const goal = t.moments.find(m => m.kind === "goal");
  assert.equal(goal.atSeconds, 17.5);
  assert.deepEqual(t.goalIds, [goal.id]);
  assert.equal(goal.required, true);
});

test("both sources report the goal: one goal, at the frame analysis time", () => {
  const t = timelineFor([moment(17.9, "goal")], {
    events: [{ kind: "goal", timestampSeconds: 17.5, description: "in", confidence: 0.85 }] });
  assert.equal(t.moments.filter(m => m.kind === "goal").length, 1);
  assert.equal(t.moments.find(m => m.kind === "goal").atSeconds, 17.5);
});

for (const [role, kind] of [["goalkeeper", "save"], ["defender", "tackle"], ["midfielder", "through_ball"]]) {
  test(`player spotlight: a ${role}'s ${kind} is the star moment, even with no goal`, () => {
    const t = timelineFor([
      moment(2, "pass"), moment(6, kind, { starInvolved: true, importance: 3 }), moment(9, "shot"),
    ]);
    const star = t.moments.find(m => m.id === t.starMomentId);
    assert.equal(star.kind, kind);
    assert.equal(star.required, true);
    assert.deepEqual(t.goalIds, []);
  });
}

test("team focus: the decisive team moment is the climax", () => {
  const t = timelineFor([moment(2, "pass"), moment(8, "goal")], { focusMode: "team", playerName: null });
  assert.equal(t.moments.find(m => m.id === t.starMomentId).kind, "goal");
});

test("not sure which player is the star: no action is forced onto them", () => {
  const t = timelineFor([moment(6, "save", { starInvolved: true, importance: 3 })],
    { star: { seen: true, description: "", confidence: 0.3 } });
  assert.equal(t.starMomentId, null);
  assert.match(writerPrompt({ timeline: t, durationSeconds: 20, personality: "epic", language: "en", voiceId: "x" }),
    /without claiming a specific action was theirs/);
});

// ---------- CHECK: the safety net

const goalTimeline = () => timelineFor([moment(2, "dribble", { starInvolved: true, importance: 2 }), moment(17.5, "goal", { starInvolved: true })]);

test("the real failure is caught: build-up lines but no goal call", () => {
  const issues = checkScript({ lines: [
    line(0.3, "Rangers on the move, Mandy picks it up"),
    line(3, "She cuts inside, threads it across the face of goal"),
  ], crowd: [] }, goalTimeline(), 20.94, "en");
  assert(issues.some(i => /goal at 17.50s must get a real goal call/.test(i)), issues.join("\n"));
});

test("a great script passes: goal called as it goes in, Mandy named at her moment", () => {
  const issues = checkScript({ lines: [
    line(0.3, "Rangers on the move, and here's Mandy"),
    line(3, "She glides past one, past two"),
    line(17.5, "GOAL! GOAL! GOAL! Mandy, you beauty!", "peak", "m2"),
  ], crowd: [] }, goalTimeline(), 20.94, "en");
  assert.deepEqual(issues, []);
});

test("no confirmed goal: calling one is caught", () => {
  const t = timelineFor([moment(6, "save", { starInvolved: true, importance: 3 })]);
  const issues = checkScript({ lines: [line(0.3, "Rangers"), line(6, "Mandy! GOAL! It is in!")], crowd: [] }, t, 12, "en");
  assert(issues.some(i => /no confirmed goal/.test(i)), issues.join("\n"));
  const fine = checkScript({ lines: [line(0.3, "Rangers under pressure"), line(6, "What a save from Mandy!")], crowd: [] }, t, 12, "en");
  assert.deepEqual(fine, []);
});

test("goal called early, missing names and over-long lines are caught", () => {
  const issues = checkScript({ lines: [
    line(0.3, "Gooooal! one two three four five six seven eight nine ten eleven twelve"),
    line(1.5, "and in"),
    line(17.5, "GOAL!"),
  ], crowd: [] }, goalTimeline(), 20.94, "en");
  assert(issues.some(i => /before it happens/.test(i)));
  assert(issues.some(i => /"Mandy" must be spoken/.test(i)));
  assert(issues.some(i => /has 13 words but only/.test(i)));
});

test("Spanish and Arabic goal calls count", () => {
  const t = timelineFor([moment(5, "goal", { starInvolved: true })], { playerName: "Leo", teamName: "Atleti" });
  assert.deepEqual(checkScript({ lines: [line(0.3, "Atleti al ataque"), line(5, "¡Gooool! ¡Leo!", "peak")], crowd: [] }, t, 9, "es"), []);
  const ta = timelineFor([moment(5, "goal", { starInvolved: true })], { playerName: "سامي", teamName: "النجوم" });
  assert.deepEqual(checkScript({ lines: [line(0.3, "النجوم يهاجمون"), line(5, "جووووول! سامي!", "peak")], crowd: [] }, ta, 9, "ar"), []);
});

// ---------- WRITE: drafts, editor, rewrite — never patched

test("writer: failing drafts are rewritten with reasons; a pass is used as written", async () => {
  const t = goalTimeline();
  const bad = { lines: [line(0.3, "Rangers, Mandy on the ball"), line(3, "across the face of goal")], crowd: [] };
  const good = { lines: [line(0.3, "Rangers, Mandy on the ball"), line(17.5, "GOAL! GOAL! GOAL! Mandy!", "peak")], crowd: [] };
  const prompts = [];
  const script = await writeCheckedScript({ timeline: t, durationSeconds: 20.94, personality: "epic", language: "en", voiceId: "x",
    write: async prompt => { prompts.push(prompt); return prompt.includes("must be rewritten") ? good : bad; } });
  assert.deepEqual(script, good);
  assert(prompts.at(-1).includes("The goal at 17.50s must get a real goal call"));
});

test("writer: if it cannot pass, the clip fails honestly instead of being delivered incomplete", async () => {
  const bad = { lines: [line(0.3, "Rangers, Mandy on the ball")], crowd: [] };
  await assert.rejects(writeCheckedScript({ timeline: goalTimeline(), durationSeconds: 20.94, personality: "epic",
    language: "en", voiceId: "x", write: async () => bad }), /PREMIUM_SCRIPT_CHECK_FAILED/);
});

test("writer: several passing drafts go to the editor, who picks the best", async () => {
  let n = 0;
  const draft = () => ({ lines: [line(0.3, `Rangers, Mandy on the ball ${++n}`), line(17.5, "GOAL! Mandy!", "peak")], crowd: [] });
  const script = await writeCheckedScript({ timeline: goalTimeline(), durationSeconds: 20.94, personality: "epic", language: "en",
    voiceId: "x", write: async () => draft(), judge: async () => ({ best: 2 }) });
  assert.match(script.lines[0].text, /2$/);
});

// ---------- PERFORM: must-call lines locked to their moment

test("goal line is tagged must-call and always carries a roar at the goal instant", () => {
  const t = goalTimeline();
  const segments = scriptToSegments({ lines: [line(0.3, "Rangers, Mandy"), line(17.6, "GOAL! Mandy!", "peak")],
    crowd: [{ atSeconds: 1, kind: "swell" }] }, t, 20.94, "en");
  assert.match(segments[1].delivery, /must=/);
  assert.match(segments[1].delivery, /crowd=roar@-0\.1/);
  assert.equal(voiceDelivery(segments[1].delivery), "explosive", "tags never reach the voice");
});

test("must-call lines never move; others wait, speed up a little, or are left out", () => {
  const seg = (startSeconds, must = false) => ({ startSeconds, spokenText: `l${startSeconds}`,
    delivery: must ? "explosive; must=m1" : "steady", targetDurationSeconds: 1 });
  const placed = placeLines([
    { segment: seg(0), duration: 2.4 },        // runs into the next line
    { segment: seg(2), duration: 1.5 },        // waits to 2.5, but must end by 3.9: 1.4s room → sped up
    { segment: seg(3.5), duration: 3 },        // no room before the goal: left out
    { segment: seg(4, true), duration: 2 },    // the goal: exactly at 4.0
  ], 10);
  assert.deepEqual(placed.map(p => p.index), [0, 1, 3]);
  assert.equal(placed.find(p => p.index === 3).startSeconds, 4);
  assert(placed.find(p => p.index === 1).tempo > 1 && placed.find(p => p.index === 1).tempo <= 1.15);
});

test("a must-call line that cannot be performed in time fails the clip, never silently drops it", () => {
  const seg = { startSeconds: 8, spokenText: "GOAL! long celebration", delivery: "explosive; must=m1", targetDurationSeconds: 1 };
  assert.throws(() => placeLines([{ segment: seg, duration: 4 }], 10), /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/);
});

// ---------- CROWD

test("a writer's swell can never cancel the goal roar; clashing cues are skipped, not stacked", () => {
  const tracks = [
    { startSeconds: 0.3, segment: { delivery: "urgent rising; crowd=swell@1" } },
    { startSeconds: 17.5, segment: { delivery: "explosive; crowd=applause@0.5" } },
  ];
  const cues = crowdCuesFromTracks(tracks, 20.94, [17.5]);
  assert.deepEqual(cues.map(c => c.kind), ["swell", "roar"]);
  assert.equal(cues[1].startSeconds, 17.5);
  assert(cues[1].gain > cues[0].gain);
});

// ---------- SECOND LOOK at goals only one analysis saw

test("a goal both analyses saw is not questioned", () => {
  const t = timelineFor([moment(17.9, "goal")], {
    events: [{ kind: "goal", timestampSeconds: 17.5, description: "in", confidence: 0.85 }] });
  assert.deepEqual(disputedGoals(t), []);
});

test("a goal only one analysis saw gets a second look", () => {
  const t = timelineFor([moment(3, "pass")], {
    events: [{ kind: "goal", timestampSeconds: 17.5, description: "in", confidence: 0.85 }] });
  assert.equal(disputedGoals(t).length, 1);
});

test("second look says it went in: the goal is called, at the confirmed time", () => {
  const t = timelineFor([moment(3, "pass")], {
    events: [{ kind: "goal", timestampSeconds: 17.5, description: "in", confidence: 0.85 }] });
  const id = t.goalIds[0];
  applyGoalCheck(t, id, { goal: true, atSeconds: 17.7, confidence: 0.9, whatHappened: "" });
  assert.deepEqual(t.goalIds, [id]);
  assert.equal(t.moments.find(m => m.id === id).atSeconds, 17.7);
});

test("second look says it did not go in: no goal is announced, the near miss remains", () => {
  const t = timelineFor([moment(3, "pass"), moment(12, "goal", { confidence: 0.75 })]);
  const id = t.goalIds[0];
  applyGoalCheck(t, id, { goal: false, atSeconds: 12, confidence: 0.9, whatHappened: "Saved by the keeper's fingertips" });
  assert.deepEqual(t.goalIds, []);
  assert.equal(t.moments.find(m => m.id === id).kind, "near_miss");
  const issues = checkScript({ lines: [line(0.3, "Rangers, here's Mandy"), line(12, "GOAL! Mandy!", "peak")], crowd: [] }, t, 20, "en");
  assert(issues.some(i => /no confirmed goal/.test(i)), "a false goal call is now caught");
});

test("second look unavailable or unsure: the goal is kept (never miss a real goal)", () => {
  const t = timelineFor([moment(12, "goal", { confidence: 0.75 })]);
  const id = t.goalIds[0];
  applyGoalCheck(t, id, null);
  applyGoalCheck(t, id, { goal: false, atSeconds: 12, confidence: 0.4, whatHappened: "" });
  assert.deepEqual(t.goalIds, [id]);
});

// ---------- PERFORM: one continuous take first, verified

test("a one-take result that moved a must-call line is rejected", () => {
  const goal = { startSeconds: 17.5, spokenText: "GOAL!", delivery: "explosive; must=m2", targetDurationSeconds: 2 };
  assert.equal(oneTakeKeepsMustCalls([goal], [{ path: "x", startSeconds: 17.38, segment: goal }]), true);
  assert.equal(oneTakeKeepsMustCalls([goal], [{ path: "x", startSeconds: 18.2, segment: goal }]), false);
  assert.equal(oneTakeKeepsMustCalls([goal], []), false);
});

test("voice stage uses the one take when it keeps the must-calls, else voices line by line", async () => {
  const goal = { startSeconds: 4, spokenText: "GOAL!", delivery: "explosive; must=m1", targetDurationSeconds: 1 };
  const good = await voiceSimpleLines({ segments: [goal], clipDuration: 8, workDir: temp,
    speak: async () => { throw new Error("should not be called"); }, probeDuration: async () => 1,
    changeTempo: async () => {}, oneTake: async () => [{ path: "take", startSeconds: 3.9, segment: goal }] });
  assert.equal(good[0].path, "take");
  let spoken = 0;
  const fallback = await voiceSimpleLines({ segments: [goal], clipDuration: 8, workDir: temp,
    speak: async () => { spoken++; return Buffer.from("x"); }, probeDuration: async () => 1,
    changeTempo: async () => {}, oneTake: async () => null });
  assert.equal(spoken, 1);
  assert.equal(fallback[0].startSeconds, 4);
});

// ---------- LISTEN: the finished clip is checked before anyone sees it

test("listening verdict: every must-call heard on time, nothing cut off or buried", () => {
  const tracks = [{ startSeconds: 17.5, segment: { spokenText: "GOAL! Mandy!", delivery: "explosive; must=m2" } }];
  const calls = mustCallsFrom(tracks);
  assert.deepEqual(calls.map(c => c.id), ["m2"]);
  const ok = { transcript: "goal mandy", mustCalls: [{ id: "m2", heardClearly: true, heardAtSeconds: 17.6 }],
    wordsCutOff: false, voiceBuriedByCrowd: false, contradictsPlay: false, notes: "" };
  assert.equal(listenVerdict(ok, calls).pass, true);
  assert.deepEqual(listenVerdict({ ...ok, mustCalls: [] }, calls).problems, ["must-call m2 not heard clearly"]);
  assert.equal(listenVerdict({ ...ok, voiceBuriedByCrowd: true }, calls).pass, false);
  assert.equal(listenVerdict({ ...ok, mustCalls: [{ id: "m2", heardClearly: true, heardAtSeconds: 20 }] }, calls).pass, false);
});
