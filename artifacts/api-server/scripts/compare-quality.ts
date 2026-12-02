/**
 * QUALITY PASS — side-by-side on real reference clips (Preview only).
 *
 * For each clip: Gemini watches it once (same analysis for everything below),
 * then
 *   SCRIPTS: the writer writes with the launch prompt and with the craft
 *            guidance (`--samples` each), with simple measurements.
 *   MIX:     the launch-prompt script is voiced ONCE, and that same voice track
 *            is mixed three ways: live (today's mixer), timing-fixed, quality pass.
 *   FULL:    the craft-guidance script voiced and mixed with the quality pass.
 * Nothing is saved to any job, nothing is charged, nothing is rendered by
 * Shotstack (the local mix is the soundtrack the customer hears).
 *
 * Run from artifacts/api-server:
 *   node scripts/run-script.mjs scripts/compare-quality.ts <clips.json> <out-dir> [--samples 2]
 * clips.json: [{ "name": "rangers-goal", "video": "/path/clip.mp4", "focusMode": "player",
 *   "playerName": "John", "teamName": "Rangers", "personality": "epic", "language": "en", "voiceId": "..." }]
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CommentaryPersonality, CommentarySegment } from "@workspace/db";
import { generateSpeechWithTimestamps } from "../src/lib/commentaryAi";
import { commentaryLanguage } from "../src/lib/commentaryLanguage";
import { mentionsName, suppliedNames } from "../src/lib/commentaryPersonalisation";
import { changeAudioTempo, measureMaxVolumeDb, probeAudioDuration, probeVideo } from "../src/lib/mediaTools";
import {
  goalTimesFromEvents, keyMomentTimesFromEvents, performCommentary, rewriteForTiming, seeClip, writeCommentary,
} from "../src/lib/simpleCommentary";

const run = promisify(execFile);
const [clipsFile, outArg] = process.argv.slice(2);
const samplesIndex = process.argv.indexOf("--samples");
const samples = samplesIndex > 0 ? Math.max(1, Number(process.argv[samplesIndex + 1]) || 1) : 2;
if (!clipsFile || !outArg) throw new Error("Usage: compare-quality.ts <clips.json> <out-dir> [--samples 2]");
const outRoot = path.resolve(outArg);
type Clip = { name: string; video: string; focusMode: "team" | "player"; playerName?: string | null; teamName: string;
  personality: CommentaryPersonality; language?: string; voiceId: string };
const clips = JSON.parse(await readFile(clipsFile, "utf8")) as Clip[];

const withGuidance = async <T>(on: boolean, work: () => Promise<T>): Promise<T> => {
  const saved = process.env.WRITER_CRAFT_GUIDANCE;
  process.env.WRITER_CRAFT_GUIDANCE = on ? "on" : "off";
  try { return await work(); } finally {
    if (saved === undefined) delete process.env.WRITER_CRAFT_GUIDANCE; else process.env.WRITER_CRAFT_GUIDANCE = saved;
  }
};

/** Measurements only: nothing here is a rule the writer must meet. */
function scriptStats(segments: CommentarySegment[], names: string[]) {
  const text = segments.map(s => s.spokenText).join(" ");
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").split(/\s+/).filter(Boolean);
  const trigrams = new Map<string, number>();
  for (let i = 0; i + 2 < words.length; i++) {
    const key = words.slice(i, i + 3).join(" ");
    if (/go+a+l|go+l/.test(key)) continue; // the goal cry is meant to ring out
    trigrams.set(key, (trigrams.get(key) ?? 0) + 1);
  }
  return {
    lines: segments.length,
    words: words.length,
    nameMentions: Object.fromEntries(names.map(name => [name,
      segments.reduce((n, s) => n + (` ${s.spokenText} `.toLowerCase().split(name.toLowerCase()).length - 1), 0)])),
    linesWithName: Object.fromEntries(names.map(name => [name, segments.filter(s => mentionsName(s.spokenText, name)).length])),
    repeatedPhrases: [...trigrams].filter(([, n]) => n > 1).map(([k, n]) => `${k} ×${n}`),
    script: segments.map(s => `${s.startSeconds.toFixed(1)}s  ${s.spokenText}`),
  };
}

const summary: Record<string, unknown> = {};
for (const clip of clips) {
  const dir = path.join(outRoot, clip.name);
  const workDir = path.join(dir, "work");
  await mkdir(workDir, { recursive: true });
  const meta = await probeVideo(clip.video);
  const subject = { focusMode: clip.focusMode, playerName: clip.playerName ?? null, teamName: clip.teamName,
    playerRole: null, playerCue: null, focusNote: null };
  const language = commentaryLanguage(clip.language ?? "en");
  const names = suppliedNames(subject.playerName, subject.teamName);
  const reports: unknown[] = [];
  const onReport = (r: Record<string, unknown>) => { reports.push(r); };

  const events = await seeClip({ ...subject, videoPath: clip.video, workDir, durationSeconds: meta.durationSeconds, onReport });
  const write = (on: boolean) => withGuidance(on, () => writeCommentary({ ...subject, events,
    durationSeconds: meta.durationSeconds, personality: clip.personality, language, voiceId: clip.voiceId, onReport }));

  const scripts: Record<string, CommentarySegment[][]> = { launch: [], craft: [] };
  for (let i = 0; i < samples; i++) {
    scripts.launch.push(await write(false));
    scripts.craft.push(await write(true));
  }

  const voice = async (segments: CommentarySegment[], on: boolean, label: string) => {
    const voiceDir = path.join(workDir, label);
    await mkdir(voiceDir, { recursive: true });
    return withGuidance(on, () => performCommentary({
      ...subject, segments, events, clipDuration: meta.durationSeconds, workDir: voiceDir,
      voiceId: clip.voiceId, personality: clip.personality, language,
      synthesize: request => generateSpeechWithTimestamps(request), voicePath: "line-by-line",
      rewrite: (previous, notes) => rewriteForTiming({ ...subject, previous, notes, events,
        durationSeconds: meta.durationSeconds, personality: clip.personality, language, voiceId: clip.voiceId, onReport }),
      probeDuration: probeAudioDuration, changeTempo: changeAudioTempo, measureLoudness: measureMaxVolumeDb, onReport,
    }));
  };
  const plan = async (tracks: Awaited<ReturnType<typeof voice>>["tracks"], name: string) => ({
    name, video: clip.video, durationSeconds: meta.durationSeconds,
    goalTimes: goalTimesFromEvents(events), keyMomentTimes: keyMomentTimesFromEvents(events, subject),
    tracks: await Promise.all(tracks.map(async t => ({ path: t.path, startSeconds: t.startSeconds,
      durationSeconds: await probeAudioDuration(t.path), goalWordAt: t.goalWordAt, delivery: t.segment.delivery }))),
  });
  const mix = async (planned: Awaited<ReturnType<typeof plan>>) => {
    const file = path.join(workDir, `${planned.name}-plan.json`);
    await writeFile(file, JSON.stringify(planned, null, 2));
    const { stdout } = await run("node", [path.resolve("test/quality/compare-crowd-mix.mjs"), dir, file],
      { maxBuffer: 32 * 1024 * 1024, cwd: path.resolve(".") });
    return JSON.parse(stdout);
  };

  // MIX: the same voice track (launch-prompt script), three mixes.
  const launchVoiced = await voice(scripts.launch[0], false, "voice-launch-script");
  const mixReport = await mix(await plan(launchVoiced.tracks, `${clip.name}-same-voice`));
  // FULL: the craft-guidance script voiced and mixed (look at the "after" video).
  const craftVoiced = await voice(scripts.craft[0], true, "voice-craft-script");
  const fullReport = await mix(await plan(craftVoiced.tracks, `${clip.name}-new-script`));

  summary[clip.name] = {
    settings: { ...subject, personality: clip.personality, language, voiceId: clip.voiceId },
    goalTimes: goalTimesFromEvents(events), keyMomentTimes: keyMomentTimesFromEvents(events, subject),
    scripts: {
      launchPrompt: scripts.launch.map(s => scriptStats(s, names)),
      craftGuidance: scripts.craft.map(s => scriptStats(s, names)),
    },
    sameVoiceMixes: mixReport.mixes,
    newScriptNewMix: fullReport.mixes.after,
  };
  await writeFile(path.join(dir, "reports.json"), JSON.stringify(reports, null, 2));
}
await writeFile(path.join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
console.log(`Done: ${path.join(outRoot, "summary.json")}`);
