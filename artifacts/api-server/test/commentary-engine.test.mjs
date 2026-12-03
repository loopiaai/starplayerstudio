// The simple commentary engine: Gemini watches and commentates in one step;
// Claude's version and Gemini's pick are optional and never blocking; only the
// goal call is locked; the system adapts instead of failing.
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
  // The persona-free description request is answered here; everything else goes to the test's stub.
  "@workspace/integrations-gemini-ai": `export const ai = { models: { generateContent: (...a) => {
    const prompt = a[0].contents[0].parts[1].text;
    if (/so vividly and precisely that your partner/.test(prompt)) {
      globalThis.__describePrompts = [...(globalThis.__describePrompts ?? []), prompt];
      return { text: JSON.stringify({ telling: "1.5s: a low through ball along the ground to Peter. 6.8s: he finishes low into the corner." }) };
    }
    return globalThis.__gemini(...a);
  } } };`,
  "@workspace/integrations-anthropic-ai": "export const anthropic = { messages: { create: (...a) => globalThis.__claude(...a) } };",
};
await build({
  entryPoints: ["commentaryEngine", "simpleCommentary"].map(n => path.resolve(import.meta.dirname, `../src/lib/${n}.ts`)),
  outdir: temp, bundle: true, splitting: true, platform: "node", format: "esm", packages: "external",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-(gemini|anthropic)-ai$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
  } }],
  logLevel: "error",
});
const engine = await import(pathToFileURL(path.join(temp, "commentaryEngine.js")));
const premium = await import(pathToFileURL(path.join(temp, "simpleCommentary.js")));

const video = path.join(temp, "clip.mp4");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=s=160x90:r=10:d=15", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
const base = { focusMode: "player", playerName: "Peter", teamName: "Rangers", personality: "hilarious", language: "en",
  voiceId: "SxQeHbQflWybAz4UUcEn", durationSeconds: 15, videoPath: video, workDir: temp };
const geminiReply = (extra = {}) => ({ isFootball: true, star: { found: true, howRecognised: "yellow boots", confidence: 0.9 },
  goals: [{ atSeconds: 6.8, confidence: 0.95 }],
  lines: [
    { startSeconds: 0.3, text: "Peter on the ball for Rangers", energy: "building", voice: [] },
    { startSeconds: 1.5, text: "through ball, and the defenders stand like lampposts", energy: "building", voice: ["mischievously"] },
    { startSeconds: 6.7, text: "GOAL! Peter!", energy: "peak", voice: [], goalWord: "GOAL" },
    { startSeconds: 10, text: "Rangers will be dining out on that one", energy: "calm", voice: [] }],
  crowd: [{ atSeconds: 1, kind: "swell" }, { atSeconds: 6.8, kind: "roar" }],
  description: "1.5s: a low through ball along the ground to Peter. 6.8s: he finishes low into the corner.", ...extra });
const ok = (json) => ({ text: JSON.stringify(json) });
const claudeSays = (json) => async () => ({ content: [{ type: "text", text: JSON.stringify(json) }], usage: { input_tokens: 1, output_tokens: 1 } });

test("replies are read leniently: bad pieces are tidied or dropped, never fail the clip", () => {
  const reply = engine.readReply({
    isFootball: true, star: { found: true, confidence: 90 }, extra: "ignored",
    goals: [{ atSeconds: 6.8, confidence: 0.9 }, { atSeconds: 7.5, confidence: 0.9 }, { atSeconds: "x" }],
    lines: [{ startSeconds: 2, text: "second", energy: "wild", voice: ["Whispers", "made-up"], goalWord: "nothere" },
      { startSeconds: 0.5, text: "first" }, { startSeconds: 99, text: "after the clip" }, { text: "no time" }, { startSeconds: 1, text: "" }],
    crowd: [{ atSeconds: 1, kind: "chant" }, { atSeconds: 2, kind: "ooh" }],
  }, 15);
  assert.deepEqual(reply.lines.map(l => l.text), ["first", "second"], "sorted; unusable lines dropped");
  assert.equal(reply.lines[1].energy, "building");
  assert.deepEqual(reply.lines[1].voice, ["whispers"]);
  assert.equal(reply.lines[1].goalWord, null, "a goal word not in the line is ignored");
  assert.equal(reply.star.confidence, 0.9, "90 read as 90%");
  assert.deepEqual(reply.goals.map(g => g.atSeconds), [6.8], "one goal per two seconds; bad entries dropped");
  assert.deepEqual(reply.crowd.map(c => c.kind), ["ooh"]);
  assert.equal(engine.readReply("not json at all", 15).lines.length, 0);
});

test("only the goal call is locked; the writer's marked goal cry anchors it; the star moment flows", () => {
  const reply = engine.readReply(geminiReply(), 15);
  const segments = engine.toSegments(reply.lines, reply.crowd, [6.8], 15, "gemini", "en");
  const locked = segments.filter(s => /must=/.test(s.delivery));
  assert.equal(locked.length, 1);
  assert.match(locked[0].delivery, /must=g1:goal@6\.80; goalword=GOAL/);
  assert.equal(locked[0].spokenText, "GOAL! Peter!");
  assert(segments.every(s => /; by=gemini/.test(s.delivery)));
  assert(segments.some(s => /crowd=swell/.test(s.delivery)));
  assert(!segments.some(s => /crowd=roar/.test(s.delivery)), "goal roars come from the confirmed goals");
  assert.equal(engine.toSegments(reply.lines, [], [], 15, "gemini", "en").filter(s => /must=/.test(s.delivery)).length, 0, "no goal, nothing locked");
});

test("watch and commentate: one Gemini call; Claude's version is judged blind; the better one is voiced", async () => {
  const prompts = [];
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    prompts.push(prompt);
    if (/two commentaries of it, A and B/.test(prompt)) {
      const claudeIsA = /COMMENTARY A:\n0\.3s  Claude/.test(prompt);
      return ok({ winner: claudeIsA ? "A" : "B", why: "sharper", faultsA: [], faultsB: [] });
    }
    return ok(geminiReply());
  };
  globalThis.__claude = claudeSays({ lines: [{ startSeconds: 0.3, text: "Claude: Rangers away", energy: "building" },
    { startSeconds: 6.7, text: "GOOOAL! Peter!", energy: "peak", goalWord: "GOOOAL" }] });
  const reports = [];
  const { events, segments } = await engine.commentate({ ...base, onReport: r => reports.push(r) });
  assert.match(segments[0].spokenText, /^Claude/, "the judge's pick is voiced");
  assert.match(segments.find(s => /must=/.test(s.delivery)).delivery, /goalword=GOOOAL/);
  assert.match(prompts[0], /WHAT WE ARE: Star Player Studio/);
  assert.match(prompts[0], /you've been given Playful/);
  assert.doesNotMatch(prompts[0], /describe what happens/, "the commentary brief doesn't ask for the description");
  assert.doesNotMatch(globalThis.__describePrompts.at(-1), /Persona|Playful|Language:|Voice:/, "the description never sees the persona");
  assert.equal(prompts.filter(p => /two commentaries of it/.test(p)).length, 2, "judged in both orders");
  assert.deepEqual(premium.goalTimesFromEvents(events), [6.8]);
  assert(events.some(e => e.kind === "telling" && /through ball/.test(e.description)));
  assert.equal(reports.find(r => r.stage === "judge").winner, "claude");
});

test("never blocking: Claude failing, or the judge failing, keeps Gemini's commentary", async () => {
  globalThis.__gemini = async (request) => /two commentaries/.test(request.contents[0].parts[1].text)
    ? ok({ nonsense: true }) : ok(geminiReply());
  globalThis.__claude = async () => { throw new Error("claude down"); };
  const down = await engine.commentate(base);
  assert.match(down.segments[0].spokenText, /^Peter on the ball/);
  globalThis.__claude = claudeSays({ lines: [{ startSeconds: 0.3, text: "Claude line", energy: "calm" }] });
  const unjudged = await engine.commentate(base);
  assert.match(unjudged.segments[0].spokenText, /^Peter on the ball/, "no valid verdict: the eyewitness keeps it");
});

test("goals: the eyewitness is trusted; only a confident 'no' from the closer look makes it recommentate", async () => {
  let recommentated = false;
  globalThis.__claude = async () => { throw new Error("off"); };
  globalThis.__gemini = async (request) => {
    const prompt = request.contents[0].parts[1].text;
    if (/Does the ball cross the goal line/.test(prompt)) return ok({ goal: false, atSeconds: 6.8, confidence: 0.9 });
    if (/that was not a goal/.test(prompt)) {
      recommentated = true;
      return ok(geminiReply({ goals: [], lines: [{ startSeconds: 0.3, text: "Peter on the ball", energy: "building" },
        { startSeconds: 6.7, text: "Inches wide!", energy: "peak" }] }));
    }
    return ok(geminiReply({ goals: [{ atSeconds: 6.8, confidence: 0.6 }] }));
  };
  const overruled = await engine.commentate(base);
  assert(recommentated);
  assert.equal(overruled.segments.filter(s => /must=/.test(s.delivery)).length, 0);
  assert.deepEqual(premium.goalTimesFromEvents(overruled.events), []);
  // An unsure "no" never removes what the eyewitness saw.
  recommentated = false;
  globalThis.__gemini = async (request) => /Does the ball cross/.test(request.contents[0].parts[1].text)
    ? ok({ goal: false, atSeconds: 6.8, confidence: 0.5 }) : ok(geminiReply({ goals: [{ atSeconds: 6.8, confidence: 0.6 }] }));
  const kept = await engine.commentate(base);
  assert(!recommentated);
  assert.deepEqual(premium.goalTimesFromEvents(kept.events), [6.8]);
});

test("not football is the only verdict that ends it; an empty commentary is retried first", async () => {
  globalThis.__claude = async () => { throw new Error("off"); };
  globalThis.__gemini = async () => ok({ isFootball: false });
  await assert.rejects(engine.commentate(base), /NOT_FOOTBALL/);
  let calls = 0;
  globalThis.__gemini = async () => { calls++; return ok(calls === 1 ? { isFootball: true, lines: [] } : geminiReply()); };
  const second = await engine.commentate(base);
  assert.equal(calls, 2);
  assert(second.segments.length > 0);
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
