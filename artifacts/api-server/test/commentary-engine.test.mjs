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
const isVerify = (prompt) => /looking closer at the moment/.test(prompt);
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

test("watch, verify the moment, commentate, second take: in that order, from its own notes, no persona while watching", async () => {
  const prompts = [], models = [], videos = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.push(prompt); models.push(request.model); videos.push(request.contents[0].parts[0]);
    if (isWatch(prompt)) return ok(watchReply());
    if (isVerify(prompt)) return ok({ touch: "A first-time side-foot with the right boot, struck low.", outcome: "It beats the keeper's dive and crosses the line inside the right post: a goal.", goal: true, goalAtSeconds: 6.9, confidence: 0.95 });
    if (isSecondTake(prompt)) return ok(commentaryReply({ lines: [
      { startSeconds: 0.3, text: "The keeper launches it, and Peter is away for Rangers", energy: "building", voice: [] },
      { startSeconds: 6.7, text: "GOAL! Side-footed into the bottom corner, Peter!", energy: "peak", voice: [], goalWord: "GOAL" },
      { startSeconds: 10, text: "Rangers will be dining out on that one", energy: "calm", voice: [] }] }));
    if (isCommentate(prompt)) return ok(commentaryReply({ goals: [{ atSeconds: 6.9, confidence: 0.95 }] }));
    throw new Error(`unexpected prompt: ${prompt.slice(0, 80)}`);
  };
  const reports = [];
  const { events, segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
  assert.equal(prompts.length, 4, "four calls: watch, verify the moment, commentate, second take");
  assert(isWatch(prompts[0]) && isVerify(prompts[1]) && isCommentate(prompts[2]) && isSecondTake(prompts[3]), "in that order");
  assert.deepEqual(models, ["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.8-pro", "gemini-3.8-pro"], "eyes on the fast model, words on the top model");
  assert.doesNotMatch(prompts[0], /Persona|Playful|Language:|Voice:/, "watching never sees the persona");
  assert.match(prompts[0], /from the very first frame/);
  assert.match(prompts[0], /Captions, text and buttons, and a loop back to the start, are part of the recording, not the play/);
  assert.match(prompts[1], /named the moment it exists for: at 6\.8 seconds, Peter's low first-time finish into the corner/);
  assert.match(prompts[1], /Here are seconds 5\.3 to 9\.3 of that clip, every frame, in full detail\. This is the closer look, and it decides/);
  assert.match(prompts[1], /follow the ball to where it ends up/);
  assert.equal(videos[1].videoMetadata.fps, 24, "the closer look watches every frame");
  assert(videos[1].inlineData.data !== videos[0].inlineData.data, "a different video: the seconds around the moment");
  assert.match(prompts[2], /here is what you noted as you watched it, second by second:\n0\.0s: the keeper in yellow/, "commentates from its own notes");
  assert.match(prompts[2], /A closer look at the moment at 6\.8s, every frame, and this is what it was: A first-time side-foot with the right boot, struck low\. It beats the keeper's dive/, "the closer look joins the notes");
  assert.match(prompts[2], /THE MOMENT this clip exists for, from your notes: at 6\.9 seconds, A first-time side-foot with the right boot, struck low\. It beats the keeper's dive and crosses the line/, "when sure, the closer look is the moment the writer gets");
  assert.match(prompts[2], /you've been given Playful/);
  assert.match(prompts[2], /WHAT WE ARE: Star Player Studio/);
  assert.match(prompts[3], /YOUR FIRST TAKE \(data\):\n0\.3s  The keeper launches it/);
  assert.match(prompts[3], /Hear it back against the clip/);
  assert.match(segments[0].spokenText, /^The keeper launches it/);
  assert.equal(segments.length, 3, "the second take is what we voice");
  assert.match(segments.find(s => /must=/.test(s.delivery)).spokenText, /Side-footed into the bottom corner/);
  assert.match(segments.find(s => /must=/.test(s.delivery)).delivery, /goalword=GOAL/);
  assert.deepEqual(premium.goalTimesFromEvents(events), [6.9], "the goal is at the verified second");
  assert(events.some(e => e.kind === "telling" && e.description.startsWith(NOTES)), "the notes are kept with the clip");
  assert(events.some(e => e.kind === "the_moment" && e.timestampSeconds === 6.9), "the moment is kept with the clip");
  assert.deepEqual(reports.map(r => r.stage), ["watch", "moment-verified", "commentate", "second-take"]);
  assert.equal(reports[1].decides, true);
});

test("the closer look and the second take never fail a clip: when either falls over, the first look and the first take stand", async () => {
  const prompts = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.push(prompt);
    if (isWatch(prompt)) return ok(watchReply());
    if (isVerify(prompt)) throw new Error("503 overloaded");
    if (isSecondTake(prompt)) return ok({ lines: [] });
    return ok(commentaryReply());
  };
  const reports = [];
  const { segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
  assert.equal(segments.length, 4, "the first take is voiced");
  assert.match(prompts.find(isCommentate), /THE MOMENT this clip exists for, from your notes: at 6\.8 seconds, Peter's low first-time finish into the corner/);
  assert.deepEqual(reports.map(r => r.stage), ["watch", "moment-verified", "commentate"]);
  assert.match(String(reports[1].skipped), /overloaded/);
  // A closer look that can't tell, or says nothing usable, changes nothing.
  for (const reply of [{ touch: "[unclear]", outcome: "unclear" }, { touch: "", outcome: "" }, {}]) {
    globalThis.__gemini = async (request) => {
      const prompt = request.contents[0].parts[1].text;
      if (isWatch(prompt)) return ok(watchReply());
      if (isVerify(prompt)) return ok(reply);
      if (isSecondTake(prompt)) return ok({ lines: [] });
      assert.match(prompt, /at 6\.8 seconds, Peter's low first-time finish into the corner\n/, "the moment is untouched");
      return ok(commentaryReply());
    };
    const { events } = await engine.commentate(base);
    assert.equal(events.find(e => e.kind === "the_moment").timestampSeconds, 6.8);
  }
  // An unsure closer look adds what it saw without overruling; the writer's declared goal stands as declared.
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isVerify(prompt)) return ok({ touch: "a side-foot", outcome: "it may have gone wide", goal: false, goalAtSeconds: null, confidence: 0.4 });
    if (isSecondTake(prompt)) return ok({ lines: [] });
    assert.match(prompt, /at 6\.8 seconds, Peter's low first-time finish into the corner\. Seen closer: a side-foot it may have gone wide/);
    return ok(commentaryReply());
  };
  const unsure = await engine.commentate(base);
  assert.deepEqual(premium.goalTimesFromEvents(unsure.events), [6.8]);
  // No moment named: no closer look at all.
  prompts.length = 0;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.push(prompt);
    if (isWatch(prompt)) return ok(watchReply({ theMoment: null, moments: [] }));
    return ok(commentaryReply());
  };
  await engine.commentate(base);
  assert.equal(prompts.filter(isVerify).length, 0);
});

test("the closer look's copy: the seconds around the moment, the whole frame, every frame", async () => {
  const around = await engine.momentCopy(video, temp, 6.8, 15);
  assert.equal(around.from, 5.3); assert.equal(around.to, 9.3, "1.5s before, 2.5s after: the ball has to land");
  const early = await engine.momentCopy(video, temp, 0.2, 15);
  assert.equal(early.from, 0); assert.equal(early.to, 4, "the window is kept inside the clip");
  const late = await engine.momentCopy(video, temp, 14.9, 15);
  assert.equal(late.from, 11); assert.equal(late.to, 15);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(temp, "moment-probe.mp4"), around.video);
  const [w, , rate] = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate", "-of", "csv=p=0", path.join(temp, "moment-probe.mp4")]).toString().trim().split(",");
  assert.equal(Number(w), 160, "the whole frame, never cropped");
  assert.equal(eval(rate), 24);
});

test("goals: the commentator is trusted; only a confident 'no' from the closer look makes it take the moment again", async () => {
  let again = false;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isVerify(prompt)) return ok({});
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
    if (isVerify(prompt)) return ok({});
    if (isSecondTake(prompt)) return ok({ lines: [] });
    if (/Does the ball cross/.test(prompt)) return ok({ goal: false, atSeconds: 6.8, confidence: 0.5 });
    return ok(commentaryReply({ goals: [{ atSeconds: 6.8, confidence: 0.6 }] }));
  };
  const kept = await engine.commentate(base);
  assert(!again);
  assert.deepEqual(premium.goalTimesFromEvents(kept.events), [6.8]);
});

test("the goal nobody called: the watcher sees a post, the closer look follows the ball over the line, and the goal is called", async () => {
  const postNotes = "0.0s: Caleb picks it up on the left. 9.1s: he shoots low; the ball strikes the base of the far post and rebounds wide.";
  const postMoment = { atSeconds: 9.1, what: "Caleb's low shot off the base of the far post" };
  const calls = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply({ telling: postNotes, theMoment: postMoment }));
    if (isVerify(prompt)) return ok({ touch: "A low left-footed strike from the edge of the box.", outcome: "It hits the inside of the far post and goes in: a goal.", goal: true, goalAtSeconds: 9.2, confidence: 0.9 });
    if (/that was a goal, and it is the moment\. Call it\./.test(prompt)) {
      calls.push("again");
      return ok(commentaryReply({ goals: [{ atSeconds: 9.2, confidence: 0.95 }], lines: [
        { startSeconds: 0.3, text: "Caleb, on the left", energy: "building" },
        { startSeconds: 9.1, text: "GOAL! In off the post!", energy: "peak", goalWord: "GOAL" }] }));
    }
    if (isSecondTake(prompt)) return ok({ lines: [] });
    if (/Does the ball cross the goal line/.test(prompt)) { calls.push("line"); return ok({ goal: false, atSeconds: 9.1, confidence: 0.9 }); }
    // The writer is handed the verified moment; here it still ignores it (the safety net is tested).
    calls.push("first");
    assert.match(prompt, /THE MOMENT this clip exists for, from your notes: at 9\.2 seconds, A low left-footed strike from the edge of the box\. It hits the inside of the far post and goes in: a goal\./);
    assert.match(prompt, /A closer look at the moment at 9\.1s, every frame, and this is what it was: A low left-footed strike/);
    return ok(commentaryReply({ goals: [], lines: [{ startSeconds: 0.3, text: "Caleb, on the left", energy: "building" },
      { startSeconds: 9.0, text: "Off the foot of the post!", energy: "peak" }] }));
  };
  const reports = [];
  const { events, segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
  assert.deepEqual(calls, ["first", "again"], "no extra look at the line: the verified moment settles it");
  assert.deepEqual(premium.goalTimesFromEvents(events), [9.2], "the goal is on the record");
  assert.match(segments.find(s => /must=g1:goal@9\.20/.test(s.delivery)).spokenText, /In off the post/, "the goal call is locked to the line");
  assert.equal(reports.find(r => r.stage === "commentate").found, 9.2);
  // The other way round: the writer declares a goal near the moment, the closer look is sure it wasn't: overruled, no extra look.
  calls.length = 0;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply({ telling: postNotes, theMoment: postMoment }));
    if (isVerify(prompt)) return ok({ touch: "A low strike.", outcome: "It hits the base of the far post and rebounds wide: no goal.", goal: false, goalAtSeconds: null, confidence: 0.9 });
    if (/Does the ball cross the goal line/.test(prompt)) { calls.push("line"); return ok({ goal: true, atSeconds: 9.1, confidence: 0.9 }); }
    if (/that was not a goal/.test(prompt)) { calls.push("again"); return ok(commentaryReply({ goals: [], lines: [{ startSeconds: 0.3, text: "Caleb", energy: "building" }, { startSeconds: 9.0, text: "Post!", energy: "peak" }] })); }
    if (isSecondTake(prompt)) return ok({ lines: [] });
    return ok(commentaryReply({ goals: [{ atSeconds: 9.1, confidence: 0.6 }], lines: [{ startSeconds: 0.3, text: "Caleb", energy: "building" }, { startSeconds: 9.0, text: "GOAL!", energy: "peak", goalWord: "GOAL" }] }));
  };
  const no = await engine.commentate(base);
  assert.deepEqual(calls, ["again"]);
  assert.deepEqual(premium.goalTimesFromEvents(no.events), []);
  // A declared goal away from the moment still gets its own look when the writer wasn't sure.
  calls.length = 0;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply({ telling: postNotes, theMoment: postMoment }));
    if (isVerify(prompt)) return ok({ touch: "A low strike.", outcome: "Wide of the far post.", goal: false, goalAtSeconds: null, confidence: 0.9 });
    if (/Does the ball cross the goal line/.test(prompt)) { calls.push("line"); return ok({ goal: true, atSeconds: 3.0, confidence: 0.9 }); }
    if (isSecondTake(prompt)) return ok({ lines: [] });
    return ok(commentaryReply({ goals: [{ atSeconds: 3.0, confidence: 0.6 }], lines: [{ startSeconds: 0.3, text: "Caleb", energy: "building" }, { startSeconds: 2.9, text: "GOAL!", energy: "peak", goalWord: "GOAL" }] }));
  };
  const other = await engine.commentate(base);
  assert.deepEqual(calls, ["line"]);
  assert.deepEqual(premium.goalTimesFromEvents(other.events), [3]);
});

test("not football is the only verdict that ends it; an empty commentary is retried first", async () => {
  globalThis.__gemini = async () => ok({ isFootball: false });
  await assert.rejects(engine.commentate(base), /NOT_FOOTBALL/);
  let commentateCalls = 0;
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (isWatch(prompt)) return ok(watchReply());
    if (isVerify(prompt)) return ok({});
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
  const look = briefs.verifyMomentBrief({ ...sheet, moment: { atSeconds: 2.9, what: "the double save" }, from: 1.4, to: 5.4 });
  assert.match(look, /looking closer at the moment/);
  assert.match(look, /at 2\.9 seconds, the double save/);
  assert.match(look, /seconds 1\.4 to 5\.4 of that clip, every frame, in full detail\. This is the closer look, and it decides/);
  assert.match(look, /A ball that hits the post can still go in/);
  assert.doesNotMatch(look, /Persona|Classic|Big Moment|Playful|Bold/);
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
    if (isVerify(prompt)) return ok({});
    return ok(commentaryReply());
  };
  const { segments } = await engine.commentate(base);
  assert(segments.length > 0);
  assert(models.includes("gemini-3.8-pro") && models.filter(m => m === "gemini-3.8-flash").length >= 2);
});
