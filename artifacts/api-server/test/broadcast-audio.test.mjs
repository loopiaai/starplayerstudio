import assert from "node:assert/strict";
import { test, after } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const temp = await mkdtemp(path.join(tmpdir(), "matchday-audio-"));
after(() => rm(temp, { recursive: true, force: true }));
const root = path.resolve(import.meta.dirname, "..");
await build({
  entryPoints: ["broadcastAudio", "commentaryPersonalisation", "mediaTools"].map(
    (name) => path.join(root, "src/lib", name + ".ts"),
  ),
  bundle: true, platform: "node", format: "esm", outdir: temp, packages: "external",
});
const { isCommentaryVoice, broadcastSpeechRequest, planCrowdReactions } =
  await import(pathToFileURL(path.join(temp, "broadcastAudio.js")));
const { ensurePersonalisation, mentionsName, suppliedNames } =
  await import(pathToFileURL(path.join(temp, "commentaryPersonalisation.js")));
const { mixNarrationIntoVideo, probeVideo } =
  await import(pathToFileURL(path.join(temp, "mediaTools.js")));

test("shortlist excludes narration voices and uses the requested male selection", () => {
  assert.equal(isCommentaryVoice("Brian Deep Resonant Comforting narrations", "male"), false);
  assert.equal(isCommentaryVoice("Nathaniel Live Football Commentator", "male"), true);
  assert.equal(isCommentaryVoice("Charlie energetic hyped", "male"), true);
  assert.equal(isCommentaryVoice("Laura enthusiastic", "female"), false);
  assert.equal(isCommentaryVoice("George Warm Captivating Storyteller", "male"), false);
});
test("names match whole phrases, case-insensitively, not substrings", () => {
  assert(mentionsName("MANDY! Southall Rangers.", "mandy"));
  assert(mentionsName("Southall—Rangers", "southall rangers"));
  assert(!mentionsName("Amanda", "Mandy"));
  assert(!mentionsName("Mandyson", "Mandy"));
  assert.deepEqual(suppliedNames("  Mandy ", null), ["Mandy"]);
});
test("missing names receive an introduction without attributing an unverified action", () => {
  const segments = [
    { startSeconds: 1, spokenText: "Clearance upfield!", targetDurationSeconds: 3, delivery: "quick" },
    { startSeconds: 6, spokenText: "Past the defender!", targetDurationSeconds: 2, delivery: "excited" },
  ];
  const result = ensurePersonalisation(segments, ["Mandy", "Southall Rangers"]);
  assert.equal(result[0].startSeconds, 0);
  assert.equal(result[0].spokenText, "Mandy. Southall Rangers. Here we go!");
  assert.deepEqual(result[1], segments[0]);
  assert.deepEqual(result[2], segments[1]);
});
test("a missing club name does not force the already-used player name into the opener", () => {
  const segments = [
    { startSeconds: 3, spokenText: "Mandy takes it!", targetDurationSeconds: 1, delivery: "key action" },
    { startSeconds: 6, spokenText: "They score!", targetDurationSeconds: 1, delivery: "finish" },
  ];
  const result = ensurePersonalisation(segments, ["Mandy", "Southall Rangers"]);
  assert.equal(result[0].spokenText, "Southall Rangers. Here we go!");
  assert.deepEqual(result[1], segments[0]);
  assert.equal(result[1].spokenText, "Mandy takes it!");
});
test("already personalised scripts and absent names are left alone", () => {
  const segments = [{ spokenText: "Mandy, Southall Rangers. Here we go!", startSeconds: 0 }];
  assert.equal(ensurePersonalisation(segments, ["Mandy", "Southall Rangers"]), segments);
  assert.equal(ensurePersonalisation(segments, []), segments);
});
test("savage action calls are excited rather than flat sarcastic narration", () => {
  const request = broadcastSpeechRequest({
    text: "A rabona!", personality: "savage", delivery: "sudden burst, excited",
  });
  assert.equal(request.model_id, "eleven_v3");
  assert(!request.text.includes("[sarcastic]"));
});
test("crowd reactions never interpret description text as a goal", () => {
  const event = (kind, timestampSeconds, confidence = 0.9) =>
    ({ kind, timestampSeconds, confidence, description: "towards goal" });
  assert.deepEqual(planCrowdReactions([
    event("dribble", 1), event("shot", 5), event("save", 6),
    event("goal", 10, 0.2), event("shot", 14),
  ], 20), [5, 14]);
});

function ffmpeg(args) {
  return execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
}
for (const hasAudio of [true, false]) {
  test(`crowd remains audible beyond the 20-second loop; source audio=${hasAudio}`, async () => {
    const source = path.join(temp, `source-${hasAudio}.mp4`);
    const voice = path.join(temp, "voice.wav");
    const output = path.join(temp, `mix-${hasAudio}.mp4`);
    ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=25:d=23",
      ...(hasAudio ? ["-f", "lavfi", "-i", "sine=f=1500:d=23:sample_rate=44100",
        "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac"] : []),
      "-t", "23", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=2", voice]);
    await mixNarrationIntoVideo({
      videoPath: source, audioTracks: [{ path: voice, startSeconds: 8 }],
      outputPath: output, durationSeconds: 23,
      ambiencePath: path.join(root, "assets/audio/stadium-crowd-loop.mp3"),
      reactionTracks: [{ path: path.join(root, "assets/audio/crowd-reaction.mp3"), startSeconds: 14 }],
    });
    const meta = await probeVideo(output);
    assert(meta.hasAudio);
    assert(Math.abs(meta.durationSeconds - 23) < 0.1);
    for (const start of [0.5, 5, 8.5, 12, 19.5, 21.5]) {
      const pcm = ffmpeg(["-ss", String(start), "-i", output, "-t", "0.5",
        "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"]);
      let squares = 0;
      for (let offset = 0; offset < pcm.length; offset += 4) squares += pcm.readFloatLE(offset) ** 2;
      const db = 10 * Math.log10(squares / (pcm.length / 4));
      assert(db > -40, `audio disappeared at ${start}s: ${db}dB`);
    }
  });
}

test("source audio is muted while generated commentary and ambience remain audible", async () => {
  const source = path.join(temp, "muted-source.mp4");
  const voice = path.join(temp, "muted-voice.wav");
  const ambience = path.join(temp, "muted-ambience.wav");
  const output = path.join(temp, "muted-output.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=25:d=6",
    "-f", "lavfi", "-i", "sine=f=1500:d=6:sample_rate=44100",
    "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-t", "6", source]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=1", voice]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=100:d=6", ambience]);
  await mixNarrationIntoVideo({
    videoPath: source,
    audioTracks: [{ path: voice, startSeconds: 2.5 }],
    outputPath: output,
    durationSeconds: 6,
    ambiencePath: ambience,
    reactionTracks: [],
  });

  const amplitudeAt = (file, start, frequency) => {
    const pcm = ffmpeg(["-ss", String(start), "-i", file, "-t", "0.3",
      "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"]);
    const samples = pcm.length / 4;
    let sin = 0, cos = 0;
    for (let index = 0; index < samples; index++) {
      const angle = 2 * Math.PI * frequency * index / 8000;
      const value = pcm.readFloatLE(index * 4);
      sin += value * Math.sin(angle);
      cos += value * Math.cos(angle);
    }
    return 2 * Math.hypot(sin, cos) / samples;
  };

  const sourceTone = amplitudeAt(source, 0.5, 1500);
  const outputSourceTone = amplitudeAt(output, 0.5, 1500);
  assert(sourceTone > 0.05, `test source should contain the original tone: ${sourceTone}`);
  assert(outputSourceTone < sourceTone * 0.1,
    `source-audio tone leaked into output: ${outputSourceTone} vs ${sourceTone}`);
  assert(amplitudeAt(output, 0.5, 100) > 0.01, "generated crowd ambience disappeared");
  assert(amplitudeAt(output, 2.75, 600) > 0.01, "commentary disappeared");
  const metadata = await probeVideo(output);
  assert(metadata.hasAudio, "rendered output should keep its new soundtrack");
  assert.equal(metadata.width, 96, "rendered video picture should remain present");
  assert.equal(metadata.height, 96, "rendered video picture should remain present");
});

test("a sustained goal roar ducks beneath commentary and returns after the call", async () => {
  const source = path.join(temp, "duck-source.mp4");
  const voice = path.join(temp, "duck-voice.wav");
  const crowd = path.join(temp, "duck-bed.wav");
  const reaction = path.join(temp, "duck-roar.wav");
  const output = path.join(temp, "duck-output.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=25:d=7",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=2", voice]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=100:d=7", crowd]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=1000:d=7", reaction]); // a sustained roar: played once, never looped
  await mixNarrationIntoVideo({
    videoPath: source, audioTracks: [{ path: voice, startSeconds: 2.5 }],
    outputPath: output, durationSeconds: 7, ambiencePath: crowd,
    reactionTracks: [{ path: reaction, startSeconds: 0, gain: 0.8, durationSeconds: 6.5 }],
  });
  // Separate the roar's 1 kHz tone from the voice (600 Hz) and bed (100 Hz).
  const toneLevel = (start, frequency = 1000) => {
    const pcm = ffmpeg(["-ss", String(start), "-i", output, "-t", "0.3",
      "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"]);
    let sin = 0, cos = 0;
    const samples = pcm.length / 4;
    for (let index = 0; index < samples; index++) {
      const angle = 2 * Math.PI * frequency * index / 8000;
      const value = pcm.readFloatLE(index * 4);
      sin += value * Math.sin(angle);
      cos += value * Math.cos(angle);
    }
    return 2 * Math.hypot(sin, cos) / samples;
  };
  const before = toneLevel(1);
  const during = toneLevel(3);
  const after = toneLevel(5.5);
  const commentaryLevel = toneLevel(3, 600);
  assert(commentaryLevel > 0.01, `the actual commentary disappeared from the mix: ${commentaryLevel}`);
  assert(during < before * 0.9, `roar masked the voice: ${during} vs ${before}`);
  assert(after > during * 1.1, `roar did not recover after speech: ${after} vs ${during}`);
});

test("crowd reactions land on their moment, not at the start of the clip", async () => {
  const source = path.join(temp, "timing-source.mp4");
  const voice = path.join(temp, "timing-voice.wav");
  const silence = path.join(temp, "timing-silence.wav");
  const tone = path.join(temp, "timing-tone.wav");
  ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=25:d=16", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=1", voice]);
  ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "16", silence]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=2500:d=4:sample_rate=44100", tone]);
  const toneAt = (file, start) => {
    const pcm = ffmpeg(["-ss", String(start), "-i", file, "-t", "0.4", "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "pipe:1"]);
    const samples = pcm.length / 4;
    let sin = 0, cos = 0;
    for (let i = 0; i < samples; i++) {
      const v = pcm.readFloatLE(i * 4);
      sin += v * Math.sin(2 * Math.PI * 2500 * i / 8000);
      cos += v * Math.cos(2 * Math.PI * 2500 * i / 8000);
    }
    return 2 * Math.hypot(sin, cos) / samples;
  };
  for (const steady of [false, true]) {
    const output = path.join(temp, `timing-${steady}.mp4`);
    await mixNarrationIntoVideo({
      videoPath: source, audioTracks: [{ path: voice, startSeconds: 1 }], outputPath: output, durationSeconds: 16,
      ambiencePath: silence, ambienceSteady: steady,
      reactionTracks: [{ path: tone, startSeconds: 9.2, durationSeconds: 3, gain: 1 }],
    });
    const early = toneAt(output, 0.3);
    const onMoment = toneAt(output, 9.8);
    assert(onMoment > 0.01, `cue missing at its moment: ${onMoment}`);
    assert(early < onMoment / 20, `cue heard at the start of the clip: ${early} vs ${onMoment}`);
  }
});

test("final level: one linear gain to -14 LUFS with a safety limiter; the roar keeps its size", async () => {
  const source = path.join(temp, "level-source.mp4");
  const voice = path.join(temp, "level-voice.wav");
  const bed = path.join(temp, "level-bed.wav");
  const roar = path.join(temp, "level-roar.wav");
  const output = path.join(temp, "level-output.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=s=96x96:r=25:d=14", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=2", voice]);
  ffmpeg(["-f", "lavfi", "-i", "anoisesrc=d=60:c=pink:a=0.05", bed]);
  ffmpeg(["-f", "lavfi", "-i", "anoisesrc=d=8:c=white:a=0.5", roar]);
  const report = await mixNarrationIntoVideo({
    videoPath: source, audioTracks: [{ path: voice, startSeconds: 1 }], outputPath: output, durationSeconds: 14,
    ambiencePath: bed, ambienceSteady: true, ambienceStartSeconds: 7,
    reactionTracks: [{ path: roar, startSeconds: 6, durationSeconds: 7, gain: 1, loudnessLufs: -15 }],
  });
  assert(report, "a report for the delivered file");
  assert.equal(report.limiterCeilingDb, -1.5);
  assert(Math.abs(report.programmeLufs - -14) <= 1, `programme loudness ${report.programmeLufs}`);
  assert(report.truePeakDb <= -0.5, `true peak ${report.truePeakDb}`);
  // Linear final gain: the roar section stays well above the quiet bed section (not ironed out).
  // Perceived loudness (EBU R128) over one second.
  const lufs = (start) => {
    const result = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(start), "-t", "1", "-i", output,
      "-vn", "-af", "ebur128", "-f", "null", "-"], { encoding: "utf8" });
    return Number(result.stderr.slice(result.stderr.lastIndexOf("Summary:")).match(/I:\s*(-?[\d.]+) LUFS/)[1]);
  };
  assert(lufs(8) - lufs(4) >= 4, `roar ${lufs(8)} LUFS vs bed ${lufs(4)} LUFS`);
});

test("free first clip: the logo sits top left, set in from the edges; a paid clip has none", async () => {
  const logo = path.join(root, "assets/brand/clip-logo.png");
  const voice = path.join(temp, "logo-voice.wav");
  const bed = path.join(temp, "logo-bed.wav");
  ffmpeg(["-f", "lavfi", "-i", "sine=f=600:d=1", voice]);
  ffmpeg(["-f", "lavfi", "-i", "anoisesrc=d=10:c=pink:a=0.05", bed]);
  // A dark pitch, portrait and landscape.
  for (const [w, h] of [[540, 960], [960, 540]]) {
    const source = path.join(temp, `logo-source-${w}.mp4`);
    ffmpeg(["-f", "lavfi", "-i", `color=c=0x0b3d1a:s=${w}x${h}:r=25:d=3`, "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    const frameAt = (file) => {
      // Mean colour of the area where the logo's lime circle sits, and of the opposite corner.
      const crop = (x, y) => ffmpeg(["-ss", "1", "-i", file, "-frames:v", "1",
        "-vf", `crop=${Math.round(0.04 * Math.min(w, h))}:${Math.round(0.04 * Math.min(w, h))}:${x}:${y}`,
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
      const mean = (buf) => { let g = 0; for (let i = 1; i < buf.length; i += 3) g += buf[i]; return g / (buf.length / 3); };
      const unit = Math.min(w, h);
      return {
        logoArea: mean(crop(Math.round(0.045 * unit + 0.035 * unit), Math.round(0.08 * h + 0.017 * unit))),
        otherCorner: mean(crop(w - Math.round(0.1 * unit), Math.round(0.08 * h + 0.017 * unit))),
      };
    };
    const free = path.join(temp, `logo-free-${w}.mp4`);
    const paid = path.join(temp, `logo-paid-${w}.mp4`);
    const common = { videoPath: source, audioTracks: [{ path: voice, startSeconds: 0.5 }], durationSeconds: 3,
      ambiencePath: bed, ambienceSteady: true, reactionTracks: [] };
    await mixNarrationIntoVideo({ ...common, outputPath: free, brandLogoPath: logo });
    await mixNarrationIntoVideo({ ...common, outputPath: paid });
    const withLogo = frameAt(free);
    const without = frameAt(paid);
    assert(withLogo.logoArea > without.logoArea + 40, `logo missing (${w}x${h}): ${withLogo.logoArea} vs ${without.logoArea}`);
    assert(Math.abs(withLogo.otherCorner - without.otherCorner) < 10, "nothing else on the frame changes");
    assert.equal((await probeVideo(free)).width, w, "frame size unchanged");
  }
});
