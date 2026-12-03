// The commentary engine: Gemini watches (second by second, no persona), then
// commentates from its own notes with the clip in front of it. Only the goal
// call is locked; the system adapts instead of failing.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

await mkdir(path.resolve(import.meta.dirname, "../.data"), { recursive: true });
const temp = await mkdtemp(path.resolve(import.meta.dirname, "../.data/engine-"));
after(() => rm(temp, { recursive: true, force: true }));
const stubs = {
  "@workspace/integrations-gemini-ai": "export const ai = { models: { generateContent: (...a) => globalThis.__gemini(...a) } };",
  "@workspace/integrations-anthropic-ai": "export const anthropic = { messages: { create: () => { throw new Error('Claude is not part of the engine'); } } };",
};
await build({
  entryPoints: ["commentaryEngine", "simpleCommentary", "commentaryBriefs"].map(n => path.resolve(import.meta.dirname, `../src/lib/${n}.ts`)),
  outdir: temp, bundle: true, splitting: true, platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-(gemini|anthropic)-ai$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
  } }],
  logLevel: "error",
});
const engine = await import(pathToFileURL(path.join(temp, "commentaryEngine.js")));
const premium = await import(pathToFileURL(path.join(temp, "simpleCommentary.js")));
const briefs = await import(pathToFileURL(path.join(temp, "commentaryBriefs.js")));

const video = path.join(temp, "clip.mp4");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=s=160x90:r=10:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
const base = { focusMode: "player", playerName: "Peter", teamName: "Rangers", personality: "hilarious", language: "en",
  voiceId: "SxQeHbQflWybAz4UUcEn", durationSeconds: 15, videoPath: video, workDir: temp };
const NOTES = "0.0s: the keeper in yellow kicks it long. 1.5s: a low through ball along the ground to Peter. 6.8s: he finishes low into the corner.";
const watchReply = (extra = {}) => ({ isFootball: true, telling: NOTES, story: "Peter scores from a through ball.",
  theMoment: { atSeconds: 6.8, what: "Peter's low first-time finish into the corner" },
  star: { found: true, howRecognised: "yellow boots", confidence: 0.9 }, ...extra });
const commentaryReply = (extra = {}) => ({
  goals: [{ atSeconds: 6.8, confidence: 0.95 }],
  lines: [
    { startSeconds: 0.3, text: "The keeper launches it, and Peter is away for Rangers", energy: "building", voice: [] },
    { startSeconds: 1.5, text: "through ball, and the defenders stand like lampposts", energy: "building", voice: ["mischievously"] },
    { startSeconds: 6.7, text: "GOAL! Peter!", energy: "peak", voice: [], goalWord: "GOAL" },
    { startSeconds: 10, text: "Rangers will be dining out on that one", energy: "calm", voice: [] }],
  crowd: [{ atSeconds: 1, kind: "swell" }, { atSeconds: 6.8, kind: "roar" }], ...extra });
const ok = (json) => ({ text: JSON.stringify(json) });
const isWatch = (prompt) => /Write down what happens, as it happens/.test(prompt);
const isSecondTake = (prompt) => /YOUR FIRST TAKE \(data\)/.test(prompt);
const isCommentate = (prompt) => /Commentate on it so it lives forever/.test(prompt) && !isSecondTake(prompt);

test("the crowd: a writer's roar on a non-goal moment is kept; next to a confirmed goal it is the goal's roar", () => {
  const lines = engine.readCommentary(commentaryReply({ crowd: [{ atSeconds: 2.0, kind: "roar" }, { atSeconds: 6.9, kind: "roar" }, { atSeconds: 1, kind: "swell" }] }), 15);
  const withGoal = engine.toSegments(lines.lines, lines.crowd, [6.8], 15, "en");
  assert(withGoal.some(s => /crowd=roar@/.test(s.delivery)), "the save-style roar at 2.0s survives");
  assert.equal(withGoal.filter(s => /crowd=roar@/.test(s.delivery)).length, 1, "the roar beside the goal is not doubled");
  const noGoal = engine.toSegments(lines.lines, lines.crowd, [], 15, "en");
  assert.equal(noGoal.filter(s => /crowd=roar@/.test(s.delivery)).length, 2, "no goal: both of the writer's roars are kept as cheers");
});

test("the moment the clip exists for: named by the watcher, else its most important listed moment, else none", () => {
  assert.deepEqual(engine.readNotes(watchReply()).moment, { atSeconds: 6.8, what: "Peter's low first-time finish into the corner" });
  const listed = engine.readNotes(watchReply({ theMoment: null, moments: [
    { atSeconds: 1.5, kind: "through_ball", description: "the through ball", importance: 2 },
    { atSeconds: 6.8, kind: "goal", description: "the finish", importance: 3, starInvolved: true }] }));
  assert.deepEqual(listed.moment, { atSeconds: 6.8, what: "the finish" });
  assert.equal(engine.readNotes(watchReply({ theMoment: { atSeconds: "x" }, moments: [] })).moment, null);
  assert(engine.toEvents(listed, [6.8]).some(e => e.kind === "the_moment" && e.timestampSeconds === 6.8));
});

test("replies are read leniently: bad pieces are tidied or dropped, never fail the clip", () => {
  const c = engine.readCommentary({
    goals: [{ atSeconds: 6.8, confidence: 0.9 }, { atSeconds: 7.5, confidence: 0.9 }, { atSeconds: "x" }],
    lines: [{ startSeconds: 2, text: "second", energy: "wild", voice: ["Whispers", "made-up"], goalWord: "nothere" },
      { startSeconds: 0.5, text: "first" }, { startSeconds: 99, text: "after the clip" }, { text: "no time" }, { startSeconds: 1, text: "" }],
    crowd: [{ atSeconds: 1, kind: "chant" }, { atSeconds: 2, kind: "ooh" }],
  }, 15);
  assert.deepEqual(c.lines.map(l => l.text), ["first", "second"], "sorted; unusable lines dropped");
  assert.equal(c.lines[1].energy, "building");
  assert.deepEqual(c.lines[1].voice, ["whispers", "made-up"], "any short voice direction passes");
  assert.deepEqual(engine.readCommentary({ lines: [{ startSeconds: 1, text: "x", voice: ["Gasps", "[in awe]", "shouts", "a direction far too long to be a tag", "x1"] }] }, 15).lines[0].voice,
    ["gasps", "in awe"], "lowercased, brackets dropped, at most two, only plain words");
  assert.equal(c.lines[1].goalWord, null, "a goal word not in the line is ignored");
  assert.deepEqual(c.goals.map(g => g.atSeconds), [6.8], "one goal per two seconds; bad entries dropped");
  assert.deepEqual(c.crowd.map(x => x.kind), ["ooh"]);
  assert.equal(engine.readCommentary("not json at all", 15).lines.length, 0);
  const n = engine.readNotes({ isFootball: true, telling: NOTES, star: { confidence: 90 } });
  assert.equal(n.star.confidence, 0.9, "90 read as 90%");
  assert.equal(engine.readNotes({ isFootball: false }).isFootball, false);
});

test("only the goal call is locked; the commentator's marked goal cry anchors it; everything else flows", () => {
  const c = engine.readCommentary(commentaryReply(), 15);
  const segments = engine.toSegments(c.lines, c.crowd, [6.8], 15, "en");
  const locked = segments.filter(s => /must=/.test(s.delivery));
  assert.equal(locked.length, 1);
  assert.match(locked[0].delivery, /must=g1:goal@6\.80; goalword=GOAL/);
  assert.equal(locked[0].spokenText, "GOAL! Peter!");
  assert(segments.some(s => /crowd=swell/.test(s.delivery)));
  assert(!segments.some(s => /crowd=roar/.test(s.delivery)), "goal roars come from the confirmed goals");
  assert.equal(engine.toSegments(c.lines, [], [], 15, "en").filter(s => /must=/.test(s.delivery)).length, 0, "no goal, nothing locked");
  assert(!segments.some(s => /by=/.test(s.delivery)), "no author tags: one commentator");
});

test("watch, commentate, second take: in that order, from its own notes, no persona while watching", async () => {
  const prompts = [], models = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.push(prompt); models.push(request.model);
    if (isWatch(prompt)) return ok(watchReply());
    if (isSecondTake(prompt)) return ok(commentaryReply({ lines: [
      { startSeconds: 0.3, text: "The keeper launches it, and Peter is away for Rangers", energy: "building", voice: [] },
      { startSeconds: 6.7, text: "GOAL! Side-footed into the bottom corner, Peter!", energy: "peak", voice: [], goalWord: "GOAL" },
      { startSeconds: 10, text: "Rangers will be dining out on that one", energy: "calm", voice: [] }] }));
    if (isCommentate(prompt)) return ok(commentaryReply());
    throw new Error(`unexpected prompt: ${prompt.slice(0, 80)}`);
  };
  const reports = [];
  const { events, segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
  assert.equal(prompts.length, 3, "three calls: watch, commentate, second take; one look at the clip");
  assert(isWatch(prompts[0]) && isCommentate(prompts[1]) && isSecondTake(prompts[2]), "in that order");
  assert.deepEqual(models, ["gemini-3.8-flash", "gemini-3.8-pro", "gemini-3.8-pro"], "eyes on the fast model, words on the top model");
  assert.doesNotMatch(prompts[0], /Persona|Playful|Language:|Voice:/, "watching never sees the persona");
  assert.match(prompts[0], /from the very first frame/);
  assert.match(prompts[0], /Where the ball ends up is told by what happens next, not by the ball at the line/, "outcomes are read from what follows");
  assert.match(prompts[0], /Captions, text and buttons, and a loop back to the start, are part of the recording, not the play/);
  assert.match(prompts[1], /here is what you noted as you watched it, second by second:\n0\.0s: the keeper in yellow/, "commentates from its own notes");
  assert.match(prompts[1], /THE MOMENT this clip exists for, from your notes: at 6\.8 seconds, Peter's low first-time finish into the corner/, "the watcher's moment reaches the writer");
  assert.match(prompts[1], /you've been given Playful/);
  assert.match(prompts[1], /WHAT WE ARE: Star Player Studio/);
  assert.match(prompts[2], /YOUR FIRST TAKE \(data\):\n0\.3s  The keeper launches it/);
  assert.match(prompts[2], /Hear it back against the clip/);
  assert.match(segments[0].spokenText, /^The keeper launches it/);
  assert.equal(segments.length, 3, "the second take is what we voice");
  assert.match(segments.find(s => /must=/.test(s.delivery)).spokenText, /Side-footed into the bottom corner/);
  assert.match(segments.find(s => /must=/.test(s.delivery)).delivery, /goalword=GOAL/);
  assert.deepEqual(premium.goalTimesFromEvents(events), [6.8]);
  assert(events.some(e => e.kind === "telling" && e.description === NOTES), "the notes are kept with the clip");
  assert(events.some(e => e.kind === "the_moment" && e.timestampSeconds === 6.8), "the moment is kept with the clip");
  assert.deepEqual(reports.map(r => r.stage), ["watch", "commentate", "second-take"]);
});

test("the second take never fails a clip: when it falls over or comes back empty, the first take stands", async () => {
  for (const reply of [() => { throw new Error("503 overloaded"); }, () => ok({ lines: [] })]) {
    globalThis.__gemini = async (request) => {
      const prompt = request.contents[0].parts[1].text;
      if (isWatch(prompt)) return ok(watchReply());
      if (isSecondTake(prompt)) return reply();
      return ok(commentaryReply());
    };
    const reports = [];
    const { segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
    assert.equal(segments.length, 4, "the first take is voiced");
    assert.deepEqual(reports.map(r => r.stage), ["watch", "commentate"]);
  }
});

test("goals: the commentator is trusted; only a confident 'no' from the closer look makes it take the moment again", async () => {
  let again = false;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isSecondTake(prompt)) return ok({ lines: [] });
    if (/Does the ball cross the goal line/.test(prompt)) return ok({ goal: false, atSeconds: 6.8, confidence: 0.9 });
    if (/that was not a goal/.test(prompt)) {
      again = true;
      return ok(commentaryReply({ goals: [], lines: [{ startSeconds: 0.3, text: "Peter on the ball", energy: "building" },
        { startSeconds: 6.7, text: "Inches wide!", energy: "peak" }] }));
    }
    return ok(commentaryReply({ goals: [{ atSeconds: 6.8, confidence: 0.6 }] }));
  };
  const overruled = await engine.commentate(base);
  assert(again);
  assert.equal(overruled.segments.filter(s => /must=/.test(s.delivery)).length, 0);
  assert.deepEqual(premium.goalTimesFromEvents(overruled.events), []);
  // An unsure "no" never removes what the commentator saw.
  again = false;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isSecondTake(prompt)) return ok({ lines: [] });
    if (/Does the ball cross/.test(prompt)) return ok({ goal: false, atSeconds: 6.8, confidence: 0.5 });
    return ok(commentaryReply({ goals: [{ atSeconds: 6.8, confidence: 0.6 }] }));
  };
  const kept = await engine.commentate(base);
  assert(!again);
  assert.deepEqual(premium.goalTimesFromEvents(kept.events), [6.8]);
});

test("not football is the only verdict that ends it; an empty commentary is retried first", async () => {
  globalThis.__gemini = async () => ok({ isFootball: false });
  await assert.rejects(engine.commentate(base), /NOT_FOOTBALL/);
  let commentateCalls = 0;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isSecondTake(prompt)) return ok({ lines: [] });
    commentateCalls++;
    return ok(commentateCalls === 1 ? { lines: [] } : commentaryReply());
  };
  const second = await engine.commentate(base);
  assert.equal(commentateCalls, 2);
  assert(second.segments.length > 0);
});

test("fit: the commentator rewrites with the real timings, clip in front of it, from its own notes", async () => {
  const prompts = [];
  globalThis.__gemini = async (request) => {
    prompts.push(request.contents[0].parts[1].text);
    return ok(commentaryReply({ lines: [{ startSeconds: 0.3, text: "Tighter now", energy: "building" },
      { startSeconds: 6.7, text: "GOAL! Peter!", energy: "peak", goalWord: "GOAL" }] }));
  };
  const events = engine.toEvents(engine.readNotes(watchReply()), [6.8]);
  const previous = engine.toSegments(engine.readCommentary(commentaryReply(), 15).lines, [], [6.8], 15, "en");
  const refit = await engine.recommentateToFit({ ...base, previous, events, notes: ['Measured: "through ball, and the defenders stand like lampposts" took 4.10s when spoken; it has 3.00s available before the next line.'] });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /here is what you noted as you watched it, second by second:\n0\.0s: the keeper/);
  assert.match(prompts[0], /took 4\.10s when spoken/);
  assert.equal(refit.length, 2);
  assert.match(refit[1].delivery, /must=g1:goal@6\.80; goalword=GOAL/);
});

test("timing never fails a clip: the relaxed last pass places colliding calls instead of throwing", () => {
  const seg = (at, text, must) => ({ startSeconds: at, targetDurationSeconds: 1, spokenText: text, delivery: `peak${must ? `; must=${must}` : ""}` });
  const measured = [
    { segment: seg(5.8, "he pulls the trigger", "m1:shot@5.80"), path: "a", duration: 2.2, speechOffset: 0.1 },
    { segment: seg(6.6, "GOAL! Peter!", "g1:goal@6.60"), path: "b", duration: 1.8, speechOffset: 0.1, goalWordOffset: 0.1 },
  ];
  assert.throws(() => premium.placeLines(measured, 12), /PREMIUM_REQUIRED_CALL_DOES_NOT_FIT/, "the strict pass can't place it");
  const placed = premium.placeLines(measured, 12, true);
  assert.equal(placed.length, 2, "the relaxed pass places both");
  assert(placed[1].startSeconds >= placed[0].startSeconds);
  assert(placed.every(p => p.tempo <= 1.25));
});

test("the briefs: the team sheet shows only what was given; the commentary brief carries the notes and the persona", () => {
  const sheet = { ...base, playerRole: null, playerCue: null, focusNote: null };
  const bare = briefs.teamSheet(sheet);
  assert.match(bare, /Focus: Player spotlight, Peter\. This clip was chosen because of what Peter does in it\./);
  assert.doesNotMatch(bare, /Position|How to spot|undefined|null/);
  assert.match(bare, /They didn't say\. Find the moment yourself\./);
  const full = briefs.teamSheet({ ...sheet, playerRole: "goalkeeper", playerCue: "yellow gloves", focusNote: "the double save" });
  assert.match(full, /Position: goalkeeper/);
  assert.match(full, /How to spot them: yellow gloves/);
  assert.match(full, /What they want celebrated: the double save/);
  assert.match(briefs.teamSheet({ ...sheet, focusMode: "team", playerName: null }), /Whole team: the whole side is the story/);
  const w = briefs.watchBrief(sheet);
  assert.match(w, /the best eyes in football/);
  assert.match(w, /Follow the ball first/);
  assert.match(w, /write \[unclear\] and move on/);
  assert.match(w, /name the moment this clip exists for/);
  assert.doesNotMatch(w, /commentator in the world|Persona|Classic|Big Moment|Playful|Bold/, "watching has eyes, not a persona");
  const c = briefs.commentateBrief({ ...sheet, personality: "savage", notes: NOTES, moment: { atSeconds: 2.9, what: "the double save" } });
  assert.match(c, /THE MOMENT this clip exists for, from your notes: at 2\.9 seconds, the double save/);
  assert.match(c, /A great commentary has a shape/);
  assert.match(c, /calls exactly what happened, as your notes have it/);
  assert.doesNotMatch(briefs.commentateBrief({ ...sheet, notes: NOTES }), /THE MOMENT/, "no moment named, no line");
  assert.match(w, /A goal: the keeper fetches it out of the net, the scorer wheels away, the restart is from the centre/);
  assert.match(w, /Read the outcome from what follows, every time, and name it only then/);
  assert.match(c, /you've been given Bold/);
  assert.match(c, /beyond even Peter Drury's poetry/);
  assert.match(c, /Your voice speaks about [\d.]+ words a second/);
  assert.match(c, /"goalWord": on the line that calls a goal/);
});

test("a top model that isn't available never fails a clip: the fast model takes over", async () => {
  const models = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    models.push(request.model);
    if (request.model === "gemini-3.8-pro") throw new Error("404 model not found");
    if (isWatch(prompt)) return ok(watchReply());
    return ok(commentaryReply());
  };
  const { segments } = await engine.commentate(base);
  assert(segments.length > 0);
  assert(models.includes("gemini-3.8-pro") && models.filter(m => m === "gemini-3.8-flash").length >= 2);
});
