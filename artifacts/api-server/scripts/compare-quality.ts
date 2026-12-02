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

// Saved after every step, so a failure keeps everything finished before it.
const summaryFile = path.join(outRoot, "summary.json");
const summary: Record<string, Record<string, unknown>> = {};
await mkdir(outRoot, { recursive: true });
const save = () => writeFile(summaryFile, JSON.stringify(summary, null, 2));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

for (const clip of clips) {
  const entry: Record<string, unknown> = { status: "running", failures: [] as Array<{ step: string; error: string }> };
  summary[clip.name] = entry;
  const failures = entry.failures as Array<{ step: string; error: string }>;
  const dir = path.join(outRoot, clip.name);
  const workDir = path.join(dir, "work");
  const reports: unknown[] = [];
  const saveReports = () => writeFile(path.join(dir, "reports.json"), JSON.stringify(reports, null, 2));
  /** One step: recorded on success, logged with its error on failure; the run carries on. */
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T | null> => {
    try { return await work(); }
    catch (error) {
      failures.push({ step: name, error: errorText(error) });
      console.error(`[${clip.name}] ${name} failed: ${errorText(error)}`);
      return null;
    } finally { await save(); await saveReports().catch(() => undefined); }
  };
  await mkdir(workDir, { recursive: true });
  const meta = await step("probe", () => probeVideo(clip.video));
  if (!meta) { entry.status = "failed"; await save(); continue; }
  const subject = { focusMode: clip.focusMode, playerName: clip.playerName ?? null, teamName: clip.teamName,
    playerRole: null, playerCue: null, focusNote: null };
  const language = commentaryLanguage(clip.language ?? "en");
  const names = suppliedNames(subject.playerName, subject.teamName);
  const onReport = (r: Record<string, unknown>) => { reports.push(r); };
  entry.settings = { ...subject, personality: clip.personality, language, voiceId: clip.voiceId };

  const events = await step("analysis", () => seeClip({ ...subject, videoPath: clip.video, workDir, durationSeconds: meta.durationSeconds, onReport }));
  if (!events) { entry.status = "failed"; await save(); continue; }
  await writeFile(path.join(dir, "events.json"), JSON.stringify(events, null, 2));
  entry.goalTimes = goalTimesFromEvents(events);
  entry.keyMomentTimes = keyMomentTimesFromEvents(events, subject);

  const write = (on: boolean) => withGuidance(on, () => writeCommentary({ ...subject, events,
    durationSeconds: meta.durationSeconds, personality: clip.personality, language, voiceId: clip.voiceId, onReport }));
  const scripts: Record<"launch" | "craft", CommentarySegment[][]> = { launch: [], craft: [] };
  const stats: Record<"launchPrompt" | "craftGuidance", unknown[]> = { launchPrompt: [], craftGuidance: [] };
  entry.scripts = stats;
  for (let i = 0; i < samples; i++) {
    for (const [kind, on, key] of [["launch", false, "launchPrompt"], ["craft", true, "craftGuidance"]] as const) {
      const written = await step(`write ${kind} #${i + 1}`, () => write(on));
      stats[key].push(written ? scriptStats(written, names) : { unavailable: true, sample: i + 1 });
      if (written) scripts[kind].push(written);
      await save();
    }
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

  // MIX: the same voice track (a launch-prompt script), three mixes.
  if (scripts.launch[0]) {
    const report = await step("same voice, three mixes", async () =>
      mix(await plan((await voice(scripts.launch[0], false, "voice-launch-script")).tracks, `${clip.name}-same-voice`)));
    entry.sameVoiceMixes = report ? report.mixes : { unavailable: true };
  } else entry.sameVoiceMixes = { unavailable: true, reason: "no launch-prompt script was written" };
  // FULL: a craft-guidance script voiced and mixed (look at its "after" video).
  if (scripts.craft[0]) {
    const report = await step("new script, new mix", async () =>
      mix(await plan((await voice(scripts.craft[0], true, "voice-craft-script")).tracks, `${clip.name}-new-script`)));
    entry.newScriptNewMix = report ? report.mixes.after : { unavailable: true };
  } else entry.newScriptNewMix = { unavailable: true, reason: "no craft-guidance script was written" };

  entry.status = failures.length ? "partial" : "complete";
  await save();
}
console.log(`Done: ${summaryFile}`);
