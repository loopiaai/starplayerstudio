/**
 * Explicit, usage-billed audit: node test/audit-voice-timing.mjs --live
 * Does not create customer jobs, change voices, or touch customer media.
 * Tests the production speech fitter, then mixes and probes a neutral fixture.
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

if (!process.argv.includes("--live")) throw new Error("Pass --live to authorize provider usage for this audit.");
const root = path.resolve(import.meta.dirname, "..");
process.chdir(root);
const out = path.resolve(root, "../../generated-artifacts/voice-timing-audit");
const bundleDir = path.join(root, ".data/voice-timing-audit");
await mkdir(out, { recursive: true });
await mkdir(bundleDir, { recursive: true });
const bundlePath = path.join(bundleDir, "audit-bundle.mjs");
await build({
  stdin: {
    contents: `export { makeAudioTracks } from './src/lib/commentaryPipeline.ts';
export { listAvailableVoices } from './src/lib/commentaryAi.ts';
export { mentionsName } from './src/lib/commentaryPersonalisation.ts';
export { verifiedGoalCall, getCommentaryVoicePerformance } from './src/lib/voiceCatalogue.ts';
export { mixNarrationIntoVideo, probeVideo, probeAudioDuration } from './src/lib/mediaTools.ts';`,
    resolveDir: root,
  },
  bundle: true, platform: "node", format: "esm", external: ["pino", "pg-native"], outfile: bundlePath,
  banner: { js: "import { createRequire as auditRequire } from 'node:module'; const require = auditRequire(import.meta.url);" },
});
const { makeAudioTracks, listAvailableVoices, mentionsName, verifiedGoalCall,
  getCommentaryVoicePerformance, mixNarrationIntoVideo, probeVideo, probeAudioDuration } =
  await import(pathToFileURL(bundlePath));
const voices = await listAvailableVoices();
const cases = voices.flatMap(voice => voice.languages.map(language => ({ voice, language })));
const reportPath = path.join(out, "results.json");
let previous = { results: [] };
try { previous = JSON.parse(await readFile(reportPath, "utf8")); } catch {}
const results = previous.results ?? [];
const save = () => writeFile(reportPath, JSON.stringify({
  startedAt: previous.startedAt ?? new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  scope: "Live production speech fitting and local mixing, not visual-event analysis, subjective listening approval, or remote render",
  availableVoices: voices.map(voice => ({ name: voice.name, languages: voice.languages })),
  results,
}, null, 2));
const source = path.join(out, "neutral-10s.mp4");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
  "-i", "color=c=0x102219:s=160x90:r=25:d=10", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
console.log(JSON.stringify({ event: "audit_started", voices: voices.length, languageCases: cases.length }));
let next = 0;
async function worker() {
  while (next < cases.length) {
    const { voice, language } = cases[next++];
    const key = `${voice.voiceId}-${language}`;
    if (results.some(result => result.key === key && result.status === "passed")) continue;
    const index = results.findIndex(result => result.key === key);
    if (index >= 0) results.splice(index, 1);
    const workDir = path.join(out, key);
    await mkdir(workDir, { recursive: true });
    const names = language === "ar" ? ["عمر", "نادي الأمل"]
      : language === "es" ? ["José", "Club Atlético"]
      : language === "pt-BR" ? ["João", "Estrela"] : ["Alex", "Riverside Rangers"];
    const profile = getCommentaryVoicePerformance(voice.voiceId);
    const segments = [
      { startSeconds: 0, targetDurationSeconds: 1.2, spokenText: names.join(". ") + "!",
        delivery: "bright live match introduction, brisk" },
      { startSeconds: 1.5, targetDurationSeconds: 3.4,
        spokenText: verifiedGoalCall(language, profile.goalCallStyle, 3.4),
        delivery: `CONFIRMED_GOAL_CALL; ${profile.goalCallStyle}; emphatic goal reaction` },
    ];
    console.log(JSON.stringify({ event: "voice_started", name: voice.name, language }));
    try {
      const timings = [];
      let tracks;
      for (const duration of [10, 15, 20, 30]) {
        const fitted = await makeAudioTracks({
          language, jobId: `audit-${key}`, workDir, segments, voiceId: voice.voiceId,
          personality: "epic", clipDuration: duration, requiredNames: names,
          checkActive: async () => {}, onProgress: async () => {},
        });
        for (const name of names) assert(fitted.some(track => mentionsName(track.segment.spokenText, name)));
        for (let i = 0; i < fitted.length; i++) {
          const seconds = await probeAudioDuration(fitted[i].path);
          assert(fitted[i].startSeconds + seconds <= duration - 0.04);
          if (i + 1 < fitted.length) assert(fitted[i].startSeconds + seconds <= fitted[i + 1].startSeconds - 0.14);
        }
        assert(fitted.some(track => track.startSeconds === 1.5 && track.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")));
        timings.push(duration);
        if (duration === 10) tracks = fitted.map(track => ({ ...track }));
        // Mix immediately: later fitting may legitimately replace a cached recovery file.
        if (duration === 10) {
          const outputPath = path.join(workDir, "mixed.mp4");
          await mixNarrationIntoVideo({
            videoPath: source, audioTracks: tracks, outputPath, durationSeconds: 10, hasAudio: false,
            ambiencePath: path.join(root, "assets/audio/stadium-crowd-loop.mp3"), reactionTracks: [],
          });
          const metadata = await probeVideo(outputPath);
          assert(metadata.hasAudio);
          assert(Math.abs(metadata.durationSeconds - 10) < 0.1);
        }
      }
      const result = { key, voice: voice.name, language, status: "passed", testedDurations: timings };
      results.push(result);
      await save();
      console.log(JSON.stringify({ event: "voice_passed", ...result }));
    } catch (error) {
      const result = { key, voice: voice.name, language, status: "failed", error: error instanceof Error ? error.message : "UnknownError" };
      results.push(result);
      await save();
      console.log(JSON.stringify({ event: "voice_failed", ...result }));
    }
  }
}
await Promise.all([worker(), worker()]);
await save();
const failed = results.filter(result => result.status !== "passed");
console.log(JSON.stringify({ event: "audit_finished", passed: results.length - failed.length, failed: failed.length, reportPath }));
process.exit(failed.length ? 1 : 0);
