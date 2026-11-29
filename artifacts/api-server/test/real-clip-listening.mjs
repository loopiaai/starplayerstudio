/**
 * Explicit, one-clip, usage-billed listening check. Does not start the worker,
 * create/change customer jobs, call Stripe, publish, or send media to Shotstack.
 * Reuses the production analysis/script/fitter/mixer and saves stage results
 * so resuming the same check does not buy a second generation.
 *
 * node test/real-clip-listening.mjs --live --out generated-artifacts/<run> --prepare
 * node test/real-clip-listening.mjs --live --out generated-artifacts/<run> --generate
 * node test/real-clip-listening.mjs --live --out generated-artifacts/<run> --review
 *
 * One-take A/B (after --generate): re-voices the baseline's FINAL spoken
 * phrases (tracks.json, after fitting) as one continuous take, at the same
 * start times, with the same voice and crowd. One extra voice call only.
 * node test/real-clip-listening.mjs --live --out generated-artifacts/<run> --compare-one-take
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (!process.argv.includes("--live")) throw new Error("Explicit --live approval required.");
const root = path.resolve(import.meta.dirname, "..");
const workspace = path.resolve(root, "../..");
const requestedOut = process.argv[process.argv.indexOf("--out") + 1];
if (!process.argv.includes("--out") || !requestedOut) throw new Error("--out is required");
const out = path.resolve(workspace, requestedOut);
if (!out.startsWith(path.join(workspace, "generated-artifacts") + path.sep)) {
  throw new Error("Outputs must be in the ignored generated-artifacts directory.");
}
const input = JSON.parse(await readFile(path.join(out, "input.json"), "utf8"));
const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
const bundleDir = path.join(root, ".data", "real-clip-listening");
await mkdir(bundleDir, { recursive: true });
const bundlePath = path.join(bundleDir, "runtime.mjs");
await build({
  stdin: {
    contents: `
export { ensureLocalPrivateSource } from './src/lib/commentaryStorage.ts';
export { analyzeFootballFrames, generateCommentarySegments, listAvailableVoices } from './src/lib/commentaryAi.ts';
export { makeAudioTracks } from './src/lib/commentaryPipeline.ts';
export { commentaryEvents } from './src/lib/commentaryPipeline.ts';
export { suppliedNames, mentionsName } from './src/lib/commentaryPersonalisation.ts';
export { mixNarrationIntoVideo, extractFrames, probeVideo, probeAudioDuration } from './src/lib/mediaTools.ts';
export { planCrowdReactionCues } from './src/lib/broadcastAudio.ts';
export { renderOneTakeVoice } from './src/lib/oneTakeVoice.ts';
export { generateSpeechWithTimestamps } from './src/lib/commentaryAi.ts';
export { resilientCall } from './src/lib/providerResilience.ts';
export { ai } from '@workspace/integrations-gemini-ai';`,
    resolveDir: root,
  },
  bundle: true, platform: "node", format: "esm", outfile: bundlePath,
  external: ["pino", "pg-native"],
  plugins: [{
    name: "expose-production-event-filter-for-audit",
    setup(builder) {
      builder.onLoad({ filter: /\/commentaryPipeline\.ts$/ }, async ({ path: file }) => ({
        contents: `${await readFile(file, "utf8")}\nexport { commentaryEvents };`,
        loader: "ts",
      }));
    },
  }],
  banner: { js: 'import { createRequire as auditRequire } from "node:module"; const require = auditRequire(import.meta.url);' },
});
const runtime = await import(pathToFileURL(bundlePath));
const save = (name, value) => writeFile(path.join(out, `${name}.json`), JSON.stringify(value, null, 2));
const read = name => readFile(path.join(out, `${name}.json`), "utf8").then(JSON.parse);
const exists = file => stat(file).then(() => true, error => {
  if (error.code === "ENOENT") return false;
  throw error;
});
const stage = async (name, run) => {
  if (await exists(path.join(out, `${name}.json`))) return read(name);
  const value = await run();
  await save(name, value);
  return value;
};
const manifest = await stage("manifest", async () => ({
  fingerprint, startedAt: new Date().toISOString(), voice: input.voiceName,
  scope: "One fresh real-clip local commentary sample; no order/payment mutations or remote render",
}));
assert.equal(manifest.fingerprint, fingerprint, "Do not reuse this run directory for another input.");
const sourcePath = path.join(out, "source.mp4");
await runtime.ensureLocalPrivateSource(input.sourceObjectPath, input.expectedBytes, sourcePath);
const metadata = await stage("metadata", () => runtime.probeVideo(sourcePath));
const frames = await stage("frames", () => runtime.extractFrames(sourcePath, path.join(out, "frames")));
if (process.argv.includes("--prepare")) {
  console.log(JSON.stringify({ stage: "prepared", duration: metadata.durationSeconds, frames: frames.length }));
  process.exit(0);
}
if (process.argv.includes("--generate")) {
  const voice = (await runtime.listAvailableVoices({ curated: false }))
    .find(voice => voice.voiceId === input.voiceId);
  assert(voice, "The selected voice must still exist; never substitute another voice.");
  const events = await stage("events", () => runtime.analyzeFootballFrames(
    frames, metadata.durationSeconds,
    (completed, total) => console.log(JSON.stringify({ stage: "analysis", completed, total })),
    input.subject,
  ));
  assert(events.length, "Fresh analysis must find real events for this listening test.");
  const segments = await stage("script", () => runtime.generateCommentarySegments({
    events: runtime.commentaryEvents(events), durationSeconds: metadata.durationSeconds,
    voiceId: input.voiceId, personality: input.personality, language: input.language,
    ...input.subject,
  }));
  console.log(JSON.stringify({ stage: "script", segments }));
  const voiceDir = path.join(out, "voice");
  await mkdir(voiceDir, { recursive: true });
  const tracks = await stage("tracks", () => runtime.makeAudioTracks({
    language: input.language, jobId: "authorised-listening-test", workDir: voiceDir,
    segments, voiceId: input.voiceId, personality: input.personality,
    clipDuration: metadata.durationSeconds,
    requiredNames: runtime.suppliedNames(input.subject.playerName, input.subject.teamName),
    primaryPlayerName: input.subject.focusMode === "player" ? input.subject.playerName : null,
    events, checkActive: async () => {},
    onProgress: async (completed, total) => console.log(JSON.stringify({ stage: "voice", completed, total })),
  }));
  const timings = [];
  for (const track of tracks) {
    timings.push({ start: track.startSeconds, seconds: await runtime.probeAudioDuration(track.path),
      text: track.segment.spokenText, delivery: track.segment.delivery });
  }
  for (const name of runtime.suppliedNames(input.subject.playerName, input.subject.teamName)) {
    assert(timings.some(track => runtime.mentionsName(track.text, name)), "Missing required spoken-script name.");
  }
  let speechSeconds = 0, cursor = 0, longestGapSeconds = 0;
  for (const track of timings) {
    assert(track.start >= cursor - 0.01, "Voice overlap");
    assert(track.start + track.seconds <= metadata.durationSeconds - 0.03, "Voice cut off at clip end");
    longestGapSeconds = Math.max(longestGapSeconds, track.start - cursor);
    speechSeconds += track.seconds;
    cursor = track.start + track.seconds;
  }
  longestGapSeconds = Math.max(longestGapSeconds, metadata.durationSeconds - cursor);
  const cues = runtime.planCrowdReactionCues(events, metadata.durationSeconds);
  const outputPath = path.join(out, "commentary-sample.mp4");
  if (!(await exists(outputPath))) {
    await runtime.mixNarrationIntoVideo({
      videoPath: sourcePath, audioTracks: tracks, outputPath,
      durationSeconds: metadata.durationSeconds, hasAudio: metadata.hasAudio,
      ambiencePath: path.join(root, "assets/audio/stadium-crowd-loop.mp3"),
      reactionTracks: cues.map(cue => ({ ...cue, path: path.join(root, "assets/audio/crowd-reaction.mp3") })),
    });
  }
  const outputMetadata = await runtime.probeVideo(outputPath);
  assert(outputMetadata.hasAudio);
  assert(Math.abs(outputMetadata.durationSeconds - metadata.durationSeconds) < 0.12);
  await save("result", {
    voice: input.voiceName, durationSeconds: outputMetadata.durationSeconds, timings, cues,
    speechRatio: speechSeconds / metadata.durationSeconds, longestGapSeconds,
    scope: manifest.scope, outputPath: path.relative(workspace, outputPath),
  });
  console.log(JSON.stringify({ stage: "generated", outputPath: path.relative(workspace, outputPath),
    speechRatio: speechSeconds / metadata.durationSeconds, longestGapSeconds }));
}
if (process.argv.includes("--compare-one-take")) {
  assert(await exists(path.join(out, "tracks.json")) && await exists(path.join(out, "events.json")),
    "Run --generate first: the comparison must reuse the baseline's final spoken phrases.");
  const events = await read("events");
  // Like-for-like: re-voice exactly the phrases the baseline actually spoke
  // (after its shortening, moves and omissions), at the times it spoke them.
  // The only variable is one continuous take versus separate takes.
  const segments = (await read("tracks")).map(track => ({ ...track.segment, startSeconds: track.startSeconds }));
  const takeDir = path.join(out, "one-take");
  await mkdir(takeDir, { recursive: true });
  const planLog = [];
  let matchReport = null;
  const tracks = await stage("tracks-one-take", async () => {
    const result = await runtime.renderOneTakeVoice({
      language: input.language, workDir: takeDir, segments, voiceId: input.voiceId,
      personality: input.personality, clipDuration: metadata.durationSeconds,
      requiredNames: runtime.suppliedNames(input.subject.playerName, input.subject.teamName),
      events, synthesize: runtime.generateSpeechWithTimestamps, probeDuration: runtime.probeAudioDuration,
      onPlan: details => planLog.push(details),
      // Matched A/B only: every baseline phrase, in order, within tolerance.
      matchedComparison: { onReport: report => { matchReport = report; } },
    });
    await save("one-take-match-report", matchReport ?? { matched: false, reasons: planLog.map(d => d.reason) });
    assert(result, `NOT a matched comparison; do not present it as one. ${JSON.stringify({ planLog, matchReport })}`);
    return result;
  });
  const savedReport = await read("one-take-match-report");
  assert(savedReport.matched, "Saved one-take result is not a matched comparison.");
  const outputPath = path.join(out, "commentary-sample-one-take.mp4");
  if (!(await exists(outputPath))) {
    const cues = runtime.planCrowdReactionCues(events, metadata.durationSeconds);
    await runtime.mixNarrationIntoVideo({
      videoPath: sourcePath, audioTracks: tracks, outputPath,
      durationSeconds: metadata.durationSeconds, hasAudio: metadata.hasAudio,
      ambiencePath: path.join(root, "assets/audio/stadium-crowd-loop.mp3"),
      reactionTracks: cues.map(cue => ({ ...cue, path: path.join(root, "assets/audio/crowd-reaction.mp3") })),
    });
  }
  console.log(JSON.stringify({ stage: "compared", matched: true,
    speedAdjustment: savedReport.tempo, phraseOffsets: savedReport.phrases, plan: planLog,
    baseline: path.relative(workspace, path.join(out, "commentary-sample.mp4")),
    oneTake: path.relative(workspace, outputPath),
    pieces: tracks.map(track => ({ start: track.startSeconds, text: track.segment.spokenText })) }));
}
if (process.argv.includes("--review")) {
  const report = await stage("listening", async () => {
    const sample = path.join(out, "commentary-sample.mp4");
    assert(await exists(sample), "Generate the single sample first.");
    const reviewCopy = path.join(out, "review-copy.mp4");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", sample,
      "-vf", "fps=15,scale='min(480,iw)':-2", "-c:v", "libx264", "-preset", "veryfast",
      "-crf", "27", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", reviewCopy],
    { timeout: 120_000, maxBuffer: 1024 * 1024 });
    const bytes = await readFile(reviewCopy);
    assert(bytes.length < 5 * 1024 * 1024, "Inline video must stay below the integration payload ceiling.");
    const observation = await runtime.resilientCall("one-clip-listening-review", async signal => {
      const response = await runtime.ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: [{ role: "user", parts: [
          { text: "Review this real football clip with generated commentary. Listen to the finished AUDIO and watch the actual play independently. Do not infer words from the visuals. Do not invent a defect to satisfy the request. Transcribe exactly the speech you hear. Check whether action/goal calls align with the visible play; note if visibility prevents certainty. Assess overlap, cut-off words, unintelligibility, crowd masking the voice, prolonged unnecessary narration gaps during active play, and whether this sounds like energetic football play-by-play rather than flat narration. Enthusiastic goal cries and a regional accent are not defects. This is an automated observation, not human quality approval. Return JSON only: {\"transcript\":\"...\", \"speechOverlaps\":false, \"cutOffMidWord\":false, \"unintelligibleSpeech\":false, \"crowdMasksVoice\":false, \"unnecessaryActivePlayGaps\":false, \"commentaryMatchesVisiblePlay\":true, \"goalTimingObservation\":\"...\", \"deliveryObservation\":\"...\", \"limitations\":\"...\", \"notes\":\"...\"}." },
          { inlineData: { mimeType: "video/mp4", data: bytes.toString("base64") } },
        ] }],
        config: { responseMimeType: "application/json", maxOutputTokens: 8192, abortSignal: signal },
      });
      return JSON.parse((response.text ?? "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
    }, { attempts: 2, timeoutMs: 120_000 });
    assert.equal(typeof observation.transcript, "string");
    for (const key of ["speechOverlaps", "cutOffMidWord", "unintelligibleSpeech", "crowdMasksVoice",
      "unnecessaryActivePlayGaps", "commentaryMatchesVisiblePlay"]) assert.equal(typeof observation[key], "boolean");
    return { scope: "Automated real-clip listening observations, not human creative sign-off", ...observation };
  });
  console.log(JSON.stringify({ stage: "reviewed", ...report }));
}
process.exit(0);
