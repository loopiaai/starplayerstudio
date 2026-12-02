// Quality pass: the SAME voice track mixed with the launch crowd and with the
// quality-pass crowd, plus measurements. No provider is called.
//
//   node test/quality/compare-crowd-mix.mjs [outDir]                (built-in demo clip)
//   node test/quality/compare-crowd-mix.mjs outDir plan.json         (a real clip; see compare-quality.ts)
//
// plan.json: { video, durationSeconds, goalTimes, keyMomentTimes,
//              tracks: [{ path, startSeconds, durationSeconds, goalWordAt?, delivery }] }
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = import.meta.dirname;
const server = path.resolve(here, "../..");
const outDir = path.resolve(process.argv[2] ?? path.join(server, ".data/quality-mix"));
await mkdir(outDir, { recursive: true });

const bundleDir = path.join(server, ".data/quality-bundle");
await build({
  entryPoints: { simple: path.join(server, "src/lib/simpleCommentary.ts"), media: path.join(server, "src/lib/mediaTools.ts"),
    assets: path.join(server, "src/lib/serverAssets.ts") },
  outdir: bundleDir, bundle: true, splitting: true, platform: "node", format: "esm", logLevel: "error",
  plugins: [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /^@workspace\/integrations-(gemini|anthropic)-ai$/ }, a => ({ path: a.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const ai = {}; export const anthropic = {};", loader: "js" }));
  } }],
  external: ["drizzle-orm", "pg", "zod", "zod/*", "@google/genai", "@anthropic-ai/sdk", "pino", "pino-http"],
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
// Today's live mixer, exactly as on main (no Node-only imports, so it bundles alone).
const { execFileSync } = await import("node:child_process");
const launchSrc = path.join(bundleDir, "launch-mediaTools.ts");
await mkdir(bundleDir, { recursive: true });
const launchMixer = () => {
  for (const ref of [process.env.LAUNCH_REF, "origin/main", "main"].filter(Boolean)) {
    try { return execFileSync("git", ["show", `${ref}:artifacts/api-server/src/lib/mediaTools.ts`], { cwd: server, stdio: ["ignore", "pipe", "ignore"] }); }
    catch { /* try the next ref */ }
  }
  throw new Error("Could not read today's mixer from git (set LAUNCH_REF).");
};
await writeFile(launchSrc, launchMixer());
await build({ entryPoints: { launchMedia: launchSrc }, outdir: bundleDir, bundle: true, platform: "node", format: "esm", logLevel: "error" });
const load = n => import(pathToFileURL(path.join(bundleDir, `${n}.js`)));
const { mixNarrationIntoVideo: launchMix } = await load("launchMedia");
const { crowdCuesFromTracks, launchCrowdCues } = await load("simple");
const { mixNarrationIntoVideo } = await load("media");
const { brandLogoPath, crowdSoundPath, serverAudioAssetPath, stadiumBed, goalRoarPaths, seededIndex } = await load("assets");

const ff = (args) => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 16 * 1024 * 1024 });
const duration = async (file) => Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file])).stdout);

async function demoPlan() {
  const dir = path.join(outDir, "demo-inputs");
  await mkdir(dir, { recursive: true });
  const voices = path.resolve(server, "../matchday-ai/public/voice-previews");
  const cut = async (name, src, from, len) => {
    const file = path.join(dir, `${name}.mp3`);
    await ff(["-ss", String(from), "-t", String(len), "-i", path.join(voices, src), "-c:a", "libmp3lame", "-q:a", "2", file]);
    return file;
  };
  const font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
  const video = path.join(dir, "demo.mp4");
  const label = (t0, t1, text) => `drawtext=fontfile=${font}:text='${text}':fontcolor=white:fontsize=64:x=(w-tw)/2:y=h*0.42:enable='between(t,${t0},${t1})'`;
  await ff(["-f", "lavfi", "-i", "color=c=0x1d4d2b:s=720x1280:r=30:d=18",
    "-vf", [`drawtext=fontfile=${font}:text='%{pts\\:hms}':fontcolor=white@0.8:fontsize=36:x=24:y=24`,
      label(0.4, 4.8, "BUILD-UP"), label(5, 7, "SAVE"), label(9.2, 12.5, "GOAL"), label(12.6, 18, "PAYOFF")].join(","),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  // "runon": the build-up runs straight into a long goal call (the hard case).
  const runOn = process.env.DEMO === "runon";
  const lines = [
    { name: "build-up", src: "big-moment-caller.mp3", from: 0, len: 3.4, at: 0.4, delivery: "building; crowd=swell@2.5" },
    { name: "save", src: "big-moment-caller.mp3", from: 3.9, len: 1.6, at: 5.0, delivery: "peak; crowd=applause@0.3" },
    runOn
      ? { name: "goal-call", src: "big-moment-caller.mp3", from: 5.6, len: 5.1, at: 7.0, delivery: "CONFIRMED_GOAL_CALL; crowd=roar@0" }
      : { name: "goal-call", src: "big-moment-caller.mp3", from: 9.5, len: 1.26, at: 9.1, delivery: "CONFIRMED_GOAL_CALL; crowd=roar@0" },
    { name: "payoff", src: "power-caller.mp3", from: 0, len: 3.2, at: 13.0, delivery: "proud payoff; crowd=applause@1.5" },
  ];
  const tracks = [];
  for (const l of lines) {
    const file = await cut(l.name, l.src, l.from, l.len);
    tracks.push({ path: file, startSeconds: l.at, durationSeconds: await duration(file),
      ...(l.name === "goal-call" ? { goalWordAt: 9.2 } : {}), delivery: l.delivery });
  }
  return { name: runOn ? "demo-runon" : "demo", video, durationSeconds: 18, goalTimes: [9.2], keyMomentTimes: [5.0], tracks };
}

const plan = process.argv[3] ? JSON.parse(await readFile(process.argv[3], "utf8")) : await demoPlan();
const tracks = plan.tracks.map(t => ({ ...t, segment: { delivery: t.delivery ?? "", spokenText: "", startSeconds: t.startSeconds, targetDurationSeconds: t.durationSeconds } }));
const seed = plan.seed ?? plan.name ?? "demo";
const bed = stadiumBed();
const roars = goalRoarPaths();
// Same choices as the pipeline: roar variant per cue and bed start from the seed (deterministic).
const reaction = (cue, index) => ({ ...cue, path: cue.kind === "cheer" ? serverAudioAssetPath("crowdReaction")
  : cue.kind === "roar" ? roars[seededIndex(`${seed}:roar:${index}`, roars.length)] : crowdSoundPath(cue.kind) });
const launchReaction = (cue) => ({ ...cue, path: cue.kind === "cheer" ? serverAudioAssetPath("crowdReaction") : crowdSoundPath(cue.kind) });
const oldBed = { ambiencePath: serverAudioAssetPath("stadiumCrowdLoop") };
const steadyBed = { ambiencePath: bed.path, ambienceSteady: bed.steady, ambienceStartSeconds: bed.steady ? seededIndex(`${seed}:bed`, 40) : 0 };
const launchCues = launchCrowdCues(tracks, plan.durationSeconds, plan.goalTimes);
// Stages, so each difference can be traced to its cause.
const mixes = {
  // 1. What customers get today (live mixer from main, original bed and cues).
  live: { cues: launchCues, mixer: launchMix, bed: oldBed, reaction: launchReaction },
  // 2. Steady bed + new levelling (static gains, one linear final gain + limiter), launch cues.
  "steady-bed": { cues: launchCues, lift: 0, mixer: mixNarrationIntoVideo, bed: steadyBed, reaction: launchReaction },
  // 3. Final crowd: + one sustained roar per goal, key-moment cheers, bed lift between lines.
  final: { cues: crowdCuesFromTracks(tracks, plan.durationSeconds, plan.goalTimes, plan.keyMomentTimes),
    mixer: mixNarrationIntoVideo, bed: steadyBed, reaction },
};
if (plan.freeClipLogoCheck) mixes["final-paid-control"] = { ...mixes.final };
const logoPath = plan.freeClipLogoCheck ? brandLogoPath() : null;
if (plan.freeClipLogoCheck && !logoPath) throw new Error("FREE_CLIP_LOGO_ASSET_MISSING");

async function loudness(file, from, to) {
  const args = ["-hide_banner", "-nostats", ...(from !== undefined ? ["-ss", String(from), "-t", String(to - from)] : []),
    "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"];
  const { stderr } = await run("ffmpeg", args, { maxBuffer: 16 * 1024 * 1024 });
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const integrated = Number(summary.match(/I:\s*(-?[\d.]+|-inf) LUFS/)?.[1]);
  const peak = Number(summary.match(/Peak:\s*(-?[\d.]+|-inf) dBFS/)?.[1]);
  return { lufs: Number.isFinite(integrated) ? integrated : null, truePeakDb: Number.isFinite(peak) ? peak : null };
}

const speech = tracks.map(t => [t.startSeconds, t.startSeconds + t.durationSeconds]);
const goalCall = tracks.find(t => t.goalWordAt !== undefined);
const windows = {
  "all speech": speech,
  ...(goalCall ? {
    "goal call (essential words)": [[goalCall.startSeconds, goalCall.startSeconds + goalCall.durationSeconds]],
    "beat after the goal call": (() => {
      const end = goalCall.startSeconds + goalCall.durationSeconds;
      const next = tracks.filter(t => t.startSeconds >= end - 0.05 && t !== goalCall).map(t => t.startSeconds).sort((a, b) => a - b)[0] ?? plan.durationSeconds;
      return next - end >= 0.4 ? [[end, next]] : [];
    })(),
  } : {}),
  ...(plan.keyMomentTimes?.length ? { "key moments (cheer)": plan.keyMomentTimes.map(t => [t, Math.min(plan.durationSeconds, t + 2)]) } : {}),
};

async function windowLoudness(file, spans) {
  if (!spans.length) return null;
  // Concatenate the spans and measure them as one programme.
  const parts = path.join(outDir, `.spans-${path.basename(file)}.wav`);
  const select = spans.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join("+");
  await ff(["-i", file, "-vn", "-af", `aselect='${select}',asetpts=N/SR/TB`, parts]);
  return (await loudness(parts)).lufs;
}

/** Mix loudness every second (momentary LUFS), to see where the crowd actually is. */
async function crowdTimeline(file) {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128", "-f", "null", "-"], { maxBuffer: 32 * 1024 * 1024 });
  const points = [...stderr.matchAll(/t: *([0-9.]+) +TARGET:-23 LUFS +M: *(-?[0-9.]+)/g)].map(m => [Number(m[1]), Number(m[2])]);
  const out = {};
  for (const [t, m] of points) { const s = Math.round(t); if (Math.abs(t - s) < 0.05) out[s] = m; }
  return out;
}

const report = { clip: plan.name ?? path.basename(plan.video), durationSeconds: plan.durationSeconds, goalTimes: plan.goalTimes,
  keyMomentTimes: plan.keyMomentTimes, mixes: {} };
for (const [name, mix] of Object.entries(mixes)) {
  const common = { videoPath: plan.video, audioTracks: tracks, durationSeconds: plan.durationSeconds,
    ...mix.bed, reactionTracks: mix.cues.map(mix.reaction),
    ...(name === "final" && logoPath ? { brandLogoPath: logoPath } : {}),
    ...(mix.lift !== undefined ? { crowdBedLiftDb: mix.lift } : {}) };
  const video = path.join(outDir, `${report.clip}-${name}.mp4`);
  const mixReport = await mix.mixer({ ...common, outputPath: video });
  const voiceStem = path.join(outDir, `.${report.clip}-${name}-voice.wav`);
  const crowdStem = path.join(outDir, `.${report.clip}-${name}-crowd.wav`);
  // Stems use the new mixer's stem option with the same cues and levels; the
  // live mixer's timing bug is measured on the full mix only.
  const stemMixer = mix.mixer === launchMix ? null : mix.mixer;
  if (stemMixer) {
    await stemMixer({ ...common, outputPath: voiceStem, stem: "voice" });
    await stemMixer({ ...common, outputPath: crowdStem, stem: "crowd" });
  }
  const result = { video: path.basename(video), cues: mix.cues.map(c => `${c.kind} @${c.startSeconds.toFixed(2)}s for ${c.durationSeconds.toFixed(2)}s`),
    programme: await loudness(video), finalStage: mixReport ?? "live mixer (dynamic loudnorm)",
    brandLogoApplied: name === "final" && Boolean(logoPath),
    crowdTimeline: await crowdTimeline(video), windows: {} };
  // The goal roar, measurably: how many roars per goal, starting where, and the
  // crowd's level just before the goal, under the call and in the pause after it.
  if (stemMixer && plan.goalTimes?.length) {
    result.goalRoar = [];
    for (const goal of plan.goalTimes) {
      const roarsHere = mix.cues.filter(c => c.kind === "roar" && Math.abs(c.startSeconds - goal) < 4);
      const call = tracks.find(t => t.goalWordAt !== undefined && Math.abs(t.goalWordAt - goal) <= 1.5)
        ?? tracks.find(t => t.startSeconds <= goal + 1.2 && t.startSeconds + t.durationSeconds >= goal);
      const callEnd = call ? call.startSeconds + call.durationSeconds : goal + 2;
      const next = tracks.filter(t => t.startSeconds >= callEnd - 0.05 && t !== call).map(t => t.startSeconds).sort((a, b) => a - b)[0] ?? plan.durationSeconds;
      result.goalRoar.push({
        goal, roarCues: roarsHere.length, roarStartsAt: roarsHere.map(c => c.startSeconds),
        crowdBeforeGoalLufs: await windowLoudness(crowdStem, [[Math.max(0, goal - 1.5), goal]]),
        crowdUnderCallLufs: call ? await windowLoudness(crowdStem, [[Math.max(goal, call.startSeconds), callEnd]]) : null,
        crowdInPauseAfterCallLufs: next - callEnd >= 0.4 ? await windowLoudness(crowdStem, [[callEnd, next]]) : null,
      });
    }
  }
  for (const [label, spans] of Object.entries(windows)) {
    const mixL = await windowLoudness(video, spans);
    const voiceL = stemMixer ? await windowLoudness(voiceStem, spans) : null;
    const crowdL = stemMixer ? await windowLoudness(crowdStem, spans) : null;
    result.windows[label] = { mixLufs: mixL, voiceOverCrowdDb: voiceL !== null && crowdL !== null ? +(voiceL - crowdL).toFixed(1) : null,
      crowdLufsUnnormalised: crowdL };
  }
  report.mixes[name] = result;
}
await writeFile(path.join(outDir, `${report.clip}-report.json`), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
