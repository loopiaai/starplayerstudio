import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "one-take-voice-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/lib/oneTakeVoice.ts")],
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external",
});
const { buildOneTakeScript, locatePhrases, planOneTakePieces, oneTakeVoiceEnabled, checkMatchedComparison } =
  await import(pathToFileURL(path.join(temp, "oneTakeVoice.js")));

const line = (startSeconds, spokenText, delivery = "flowing play-by-play") =>
  ({ startSeconds, spokenText, delivery, targetDurationSeconds: 1 });
const goal = (startSeconds, spokenText) => line(startSeconds, spokenText, "CONFIRMED_GOAL_CALL; explosive");

/** Fake provider alignment: each character spoken at a steady rate, with a pause between phrases. */
function fakeAlignment(text, { secondsPerChar = 0.06, pauseAfter = [] } = {}) {
  const characters = [...text];
  const starts = [], ends = [];
  let t = 0.1;
  for (const [i, c] of characters.entries()) {
    starts.push(t);
    t += secondsPerChar;
    ends.push(t);
    if (pauseAfter.includes(i)) t += 0.4;
  }
  return { characters, character_start_times_seconds: starts, character_end_times_seconds: ends, duration: t + 0.2 };
}

function verifyPlan(plan, segments, clipDuration, names) {
  assert(plan, "expected a plan");
  for (let i = 0; i < plan.pieces.length; i++) {
    const piece = plan.pieces[i];
    assert(piece.placeAt >= 0);
    assert(piece.end <= clipDuration - 0.04, "runs past clip end");
    if (i) assert(plan.pieces[i - 1].end <= piece.placeAt + 0.011, "pieces overlap");
    const speechStart = piece.placeAt + 0; // lead-in silence only ever delays speech
    assert(speechStart + 0.13 >= segments[piece.index].startSeconds - 0.13, "speaks before the action");
  }
  for (const name of names) {
    assert(plan.pieces.some(p => segments[p.index].spokenText.includes(name)), `missing ${name}`);
  }
  for (const [index, segment] of segments.entries()) {
    if (segment.delivery.startsWith("CONFIRMED_GOAL_CALL")) {
      assert(plan.pieces.some(p => p.index === index), "goal call dropped");
    }
  }
}

test("one continuous take is the default; per-line only when explicitly requested", () => {
  delete process.env.COMMENTARY_VOICE_MODE;
  assert.equal(oneTakeVoiceEnabled(), true);
  process.env.COMMENTARY_VOICE_MODE = "per-line";
  assert.equal(oneTakeVoiceEnabled(), false);
  delete process.env.COMMENTARY_VOICE_MODE;
});

test("premium must-call lines are locked like goals: earlier chatter makes way, the call starts on its moment", () => {
  const segments = [
    line(0, "a lovely long patient spell of possession across the back line and into midfield again"),
    line(2.5, "WHAT A SAVE from Mandy!", "explosive; must=m2; crowd=applause@0.2"),
  ];
  const { text, phrases } = buildOneTakeScript(segments, "epic", "explosive");
  assert(!/must=|crowd=/.test(text), "internal tags never reach the voice");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.06 });
  const timings = locatePhrases(alignment, phrases);
  const plan = planOneTakePieces({ timings, segments, takeDuration: alignment.duration, clipDuration: 6, requiredNames: ["Mandy"] });
  assert(plan);
  const save = plan.pieces.find(p => p.index === 1);
  assert(save, "must-call line kept");
  assert(Math.abs(save.placeAt + (timings[1].speechStart - save.cutStart) / plan.tempo - 2.5) < 0.01);
  assert.deepEqual(plan.dropped, [0]);
});

test("take text keeps per-phrase performance tags in order", () => {
  const { text, phrases } = buildOneTakeScript(
    [line(0, "Maya picks it up"), goal(4, "Gooooal! Maya!")], "epic", "explosive");
  assert.deepEqual(phrases, ["Maya picks it up", "Gooooal! Maya!"]);
  assert.match(text, /^\[excited\] Maya picks it up \[excited\] \[shouts\] Gooooal! Maya!$/);
});

test("locates phrases from character timings, ignoring tags", () => {
  const text = "[excited] Down the left. [excited] [shouts] Gooooal!";
  const alignment = fakeAlignment(text);
  const timings = locatePhrases(alignment, ["Down the left.", "Gooooal!"]);
  assert(timings);
  assert(timings[0].speechStart < timings[0].speechEnd);
  assert(timings[0].speechEnd < timings[1].speechStart);
  assert.equal(timings[1].speechStart, alignment.character_start_times_seconds[text.indexOf("Gooooal!")]);
});

test("refuses to guess when the provider's text does not match the script", () => {
  assert.equal(locatePhrases(fakeAlignment("Something else entirely"), ["Down the left."]), null);
});

test("goal call starts exactly at the goal and every name survives", () => {
  const segments = [
    line(0, "Hollins Park on the move, Maya drives forward,"),
    line(2.2, "cuts inside, shapes to shoot"),
    goal(4.5, "Gooooal! Maya! What a strike!"),
  ];
  const { text, phrases } = buildOneTakeScript(segments, "epic", "explosive");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.045 });
  const timings = locatePhrases(alignment, phrases);
  const plan = planOneTakePieces({
    timings, segments, takeDuration: alignment.duration, clipDuration: 9,
    requiredNames: ["Maya", "Hollins Park"],
  });
  verifyPlan(plan, segments, 9, ["Maya", "Hollins Park"]);
  const goalPiece = plan.pieces.find(p => p.index === 2);
  const goalLead = (timings[2].speechStart - goalPiece.cutStart) / plan.tempo;
  assert(Math.abs(goalPiece.placeAt + goalLead - 4.5) < 0.01, "goal speech must start at 4.5s");
});

test("an over-long build-up drops optional chatter rather than delaying the goal", () => {
  const segments = [
    line(0, "Maya. Here we go!"),
    line(0.8, "a lovely long patient spell of possession across the back line and into midfield again"),
    goal(2.5, "Gooooal!"),
  ];
  const { text, phrases } = buildOneTakeScript(segments, "professional", "explosive");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.06 });
  const plan = planOneTakePieces({
    timings: locatePhrases(alignment, phrases), segments,
    takeDuration: alignment.duration, clipDuration: 6, requiredNames: ["Maya"],
  });
  verifyPlan(plan, segments, 6, ["Maya"]);
  assert.deepEqual(plan.dropped, [1]);
});

test("falls back (null) rather than dropping a name or cutting off the clip", () => {
  const segments = [line(0, "Maya with a long, long, long, long description of absolutely everything happening")];
  const { text, phrases } = buildOneTakeScript(segments, "professional", "classic");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.08 });
  const plan = planOneTakePieces({
    timings: locatePhrases(alignment, phrases), segments,
    takeDuration: alignment.duration, clipDuration: 3, requiredNames: ["Maya"],
  });
  assert.equal(plan, null);
});

test("prefers natural speed; speeds up the whole take uniformly only when needed", () => {
  const segments = [line(0, "Quick one-two on the edge"), line(1.6, "and it's whipped across goal")];
  const { text, phrases } = buildOneTakeScript(segments, "professional", "classic");
  const roomy = fakeAlignment(text, { secondsPerChar: 0.04 });
  const relaxed = planOneTakePieces({ timings: locatePhrases(roomy, phrases), segments,
    takeDuration: roomy.duration, clipDuration: 8, requiredNames: [] });
  assert.equal(relaxed.tempo, 1);
  const tight = fakeAlignment(text, { secondsPerChar: 0.07 });
  const squeezed = planOneTakePieces({ timings: locatePhrases(tight, phrases), segments,
    takeDuration: tight.duration, clipDuration: 3.9, requiredNames: [] });
  verifyPlan(squeezed, segments, 3.9, []);
  assert(squeezed.tempo > 1 && squeezed.tempo <= 1.18);
  assert.equal(squeezed.dropped.length, 0);
});

test("Player Spotlight: a featured player's action is never dropped as optional", () => {
  const segments = [
    line(0, "a long patient spell of possession across the back line and into midfield"),
    line(0.6, "brilliant block on the line"),
    goal(2.0, "Gooooal!"),
  ];
  const events = [{ kind: "block", timestampSeconds: 0.6, description: "block", confidence: 0.9,
    actorRole: "featured", recipientRole: "unknown", attributionConfidence: 0.8 }];
  const { text, phrases } = buildOneTakeScript(segments, "professional", "explosive");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.06 });
  const plan = planOneTakePieces({ timings: locatePhrases(alignment, phrases), segments,
    takeDuration: alignment.duration, clipDuration: 6, requiredNames: [], events });
  // Either the featured block is kept, or the plan refuses and the caller falls back.
  if (plan) assert(plan.pieces.some(p => p.index === 1), "featured action dropped");
  const withoutFeature = planOneTakePieces({ timings: locatePhrases(alignment, phrases), segments,
    takeDuration: alignment.duration, clipDuration: 6, requiredNames: [],
    events: [{ ...events[0], actorRole: "other" }] });
  assert(withoutFeature, "control: a non-featured line may be dropped to fit");
});

function planFor(segments, clipDuration, alignmentOptions = {}) {
  const { text, phrases } = buildOneTakeScript(segments, "professional", "explosive");
  const alignment = fakeAlignment(text, alignmentOptions);
  const timings = locatePhrases(alignment, phrases);
  const plan = planOneTakePieces({ timings, segments, takeDuration: alignment.duration, clipDuration, requiredNames: [] });
  return { plan, timings };
}

test("A/B gate: matched when every phrase survives in order at baseline times", () => {
  const segments = [line(0, "Down the left"), line(2, "into the box"), goal(4, "Gooooal!")];
  const { plan, timings } = planFor(segments, 8, { secondsPerChar: 0.04 });
  const report = checkMatchedComparison({ plan, timings, segments });
  assert.equal(report.matched, true, JSON.stringify(report.reasons));
  assert.equal(report.tempo, 1);
  assert.equal(report.phrases.length, 3);
  for (const phrase of report.phrases) assert(Math.abs(phrase.offsetSeconds) <= 0.25);
});

test("A/B gate: a dropped phrase means NOT a matched comparison", () => {
  const segments = [
    line(0, "Here we go!"),
    line(0.8, "a lovely long patient spell of possession across the back line and into midfield again"),
    goal(2.5, "Gooooal!"),
  ];
  const { plan, timings } = planFor(segments, 6, { secondsPerChar: 0.06 });
  assert(plan && plan.dropped.length, "fixture must force a drop");
  const report = checkMatchedComparison({ plan, timings, segments });
  assert.equal(report.matched, false);
  assert(report.reasons.some(r => r.startsWith("dropped_phrases")));
});

test("A/B gate: a phrase delayed beyond tolerance means NOT a matched comparison, and tempo is reported", () => {
  // Second phrase is scheduled before the first can finish, so it is pushed late.
  const segments = [line(0, "Picks it up in midfield and carries it forward"), line(1.8, "shoots")];
  const { plan, timings } = planFor(segments, 8, { secondsPerChar: 0.05 });
  assert(plan, "planner (production rules) still accepts this");
  const report = checkMatchedComparison({ plan, timings, segments });
  assert.equal(report.matched, false);
  assert(report.reasons.some(r => r.startsWith("phrase_1_offset_")), JSON.stringify(report.reasons));
  assert.equal(typeof report.tempo, "number");
  assert(report.phrases[1].offsetSeconds > 0.25);
});

test("premium one take: the goal WORD lands 0.1s after the crossing, build-up words before it may start earlier", () => {
  const segments = [
    line(0, "Rangers on the attack"),
    line(3.2, "he shoots, and it is GOAL!", "explosive; must=m2:goal@4.00"),
  ];
  const { text, phrases } = buildOneTakeScript(segments, "epic", "explosive");
  const alignment = fakeAlignment(text, { secondsPerChar: 0.05 });
  const timings = locatePhrases(alignment, phrases, [undefined, "GOAL"]);
  assert(timings[1].goalWordOffset > 0, "goal word found inside its phrase");
  const plan = planOneTakePieces({ timings, segments, takeDuration: alignment.duration, clipDuration: 8, requiredNames: [] });
  assert(plan && !plan.dropped.length);
  const piece = plan.pieces.find(p => p.index === 1);
  const goalWordAt = piece.placeAt + (timings[1].speechStart + timings[1].goalWordOffset - piece.cutStart) / plan.tempo;
  assert(Math.abs(goalWordAt - 4.1) < 0.01, `goal word at ${goalWordAt}`);
  assert(piece.placeAt < 4, "the build-up words start before the goal");
});

test("REGRESSION: every cut piece of a real take stays audible (fades timed on the piece, not the take)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { readFileSync } = await import("node:fs");
  const { renderOneTakeVoice } = await import(pathToFileURL(path.join(temp, "oneTakeVoice.js")));
  const dir = await mkdtemp(path.join(tmpdir(), "one-take-real-"));
  const probe = async f => Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString());
  const loud = async f => Number(/max_volume:\s*(-?[\d.]+)/.exec(
    execFileSync("sh", ["-c", `ffmpeg -hide_banner -nostats -i "${f}" -af volumedetect -f null - 2>&1`]).toString())[1]);
  const segments = [
    line(0, "Rangers break forward down the left"),
    line(3, "into the box, he shoots"),
    line(5.5, "and it is GOAL!", "explosive; must=m3:goal@6.00"),
  ];
  const tracks = await renderOneTakeVoice({
    language: "en", workDir: dir, segments, voiceId: "x", personality: "epic", clipDuration: 10, requiredNames: [],
    probeDuration: probe, measureLoudness: loud,
    synthesize: async ({ text }) => {
      execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=f=220:d=${(text.length * 0.05 + 0.3).toFixed(2)}`,
        "-c:a", "libmp3lame", path.join(dir, "fake.mp3")]);
      const characters = [...text];
      return { audio: readFileSync(path.join(dir, "fake.mp3")), alignment: { characters,
        character_start_times_seconds: characters.map((_, i) => 0.1 + i * 0.05),
        character_end_times_seconds: characters.map((_, i) => 0.15 + i * 0.05) } };
    },
  });
  assert(tracks && tracks.length === 3, "all three pieces kept");
  for (const t of tracks) assert(t.maxVolumeDb > -45, `piece "${t.segment.spokenText}" is silent (${t.maxVolumeDb} dB)`);
  await rm(dir, { recursive: true, force: true });
});
