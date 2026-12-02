/**
 * REFERENCE SET — the fixed before/after comparison for quality changes
 * (Preview only; nothing is saved to any job, charged, or rendered by Shotstack).
 *
 * Every clip is taken through the stages separately, so each difference can be
 * traced to its cause:
 *   ANALYSIS  Gemini as launched (~1 fps) vs at 5 fps: which goals and key
 *             moments are confirmed (no confirmed goal = no goal roar).
 *   WRITING   the launch prompt vs the writing stage (craft guidance, voice
 *             direction, draft-critique-improve), both from the 5 fps analysis.
 *   VOICE     the launch script voiced as launched (goal line once).
 *   MIX       that SAME voice track mixed three ways: live (today), steady bed
 *             (+ new levelling), final crowd (+ one sustained roar per goal).
 *   FULL      the new script, goal line voiced twice (better take kept), final crowd.
 * Provider usage is recorded per stage from the providers' own reports, so the
 * extra cost per clip is measured, not estimated.
 *
 * Run from artifacts/api-server:
 *   node scripts/run-script.mjs scripts/compare-quality.ts <clips.json> <out-dir>
 * clips.json: [{ "name": "toby-spotlight", "video": "/path/clip.mp4", "focusMode": "player",
 *   "playerName": "Toby", "teamName": "Rangers", "personality": "epic", "language": "en",
 *   "voiceId": "...", "heldOut": false, "freeClipLogoCheck": false }]
 * Mark about a quarter of the set "heldOut": true and don't tune against those clips;
 * the summary reports them separately.
 * Optional prices (USD) to turn usage into money: GEMINI_INPUT_USD_PER_M,
 * GEMINI_OUTPUT_USD_PER_M, ELEVENLABS_USD_PER_1K_CHARS. Claude Sonnet 5.5 is
 * priced in ($2 / $10 per million tokens).
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CommentaryPersonality, CommentarySegment, SportEvent } from "@workspace/db";
import { generateSpeechWithTimestamps } from "../src/lib/commentaryAi";
import { commentaryLanguage } from "../src/lib/commentaryLanguage";
import { mentionsName, suppliedNames } from "../src/lib/commentaryPersonalisation";
import { changeAudioTempo, measureMaxVolumeDb, probeAudioDuration, probeVideo } from "../src/lib/mediaTools";
import { onProviderUsage, type ProviderUsage } from "../src/lib/providerUsage";
import {
  goalTimesFromEvents, keyMomentTimesFromEvents, performCommentary, rewriteForTiming, seeClip, writeCommentary,
} from "../src/lib/simpleCommentary";

const run = promisify(execFile);
const [clipsFile, outArg] = process.argv.slice(2);
if (!clipsFile || !outArg) throw new Error("Usage: compare-quality.ts <clips.json> <out-dir>");
const outRoot = path.resolve(outArg);
type Clip = { name: string; video: string; focusMode: "team" | "player"; playerName?: string | null; teamName: string;
  personality: CommentaryPersonality; language?: string; voiceId: string; heldOut?: boolean; freeClipLogoCheck?: boolean };
const clips = JSON.parse(await readFile(clipsFile, "utf8")) as Clip[];

// ---- switches (each stage sets exactly what it compares)
async function withEnv<T>(values: Record<string, string | undefined>, work: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try { return await work(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
const LAUNCH = { GEMINI_WATCH_FPS: "default", WRITER_CRAFT_GUIDANCE: "off", GOAL_LINE_TAKES: "1" };
const NEW = { GEMINI_WATCH_FPS: undefined, WRITER_CRAFT_GUIDANCE: undefined, GOAL_LINE_TAKES: undefined };

// ---- measured usage, bucketed by the stage running when the provider reported it
let stage = "idle";
const usage: Array<ProviderUsage & { clip: string; stage: string }> = [];
let currentClip = "";
onProviderUsage(u => { usage.push({ ...u, clip: currentClip, stage }); });
const price = (name: string) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : null; };
function costOf(items: typeof usage) {
  const gemIn = price("GEMINI_INPUT_USD_PER_M"), gemOut = price("GEMINI_OUTPUT_USD_PER_M"), eleven = price("ELEVENLABS_USD_PER_1K_CHARS");
  const totals = { geminiInputTokens: 0, geminiOutputTokens: 0, claudeInputTokens: 0, claudeOutputTokens: 0, elevenLabsCharacters: 0 };
  for (const u of items) {
    if (u.provider === "gemini") { totals.geminiInputTokens += u.inputTokens; totals.geminiOutputTokens += u.outputTokens + u.thinkingTokens; }
    if (u.provider === "claude") { totals.claudeInputTokens += u.inputTokens; totals.claudeOutputTokens += u.outputTokens; }
    if (u.provider === "elevenlabs") totals.elevenLabsCharacters += u.characters;
  }
  const claudeUsd = totals.claudeInputTokens / 1e6 * 2 + totals.claudeOutputTokens / 1e6 * 10;
  const geminiUsd = gemIn !== null && gemOut !== null ? totals.geminiInputTokens / 1e6 * gemIn + totals.geminiOutputTokens / 1e6 * gemOut : null;
  const elevenUsd = eleven !== null ? totals.elevenLabsCharacters / 1000 * eleven : null;
  return { ...totals, claudeUsd: +claudeUsd.toFixed(4), geminiUsd: geminiUsd === null ? "set GEMINI_*_USD_PER_M" : +geminiUsd.toFixed(4),
    elevenLabsUsd: elevenUsd === null ? "set ELEVENLABS_USD_PER_1K_CHARS" : +elevenUsd.toFixed(4) };
}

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
    lines: segments.length, words: words.length,
    nameMentions: Object.fromEntries(names.map(name => [name,
      segments.reduce((n, s) => n + (` ${s.spokenText} `.toLowerCase().split(name.toLowerCase()).length - 1), 0)])),
    linesWithName: Object.fromEntries(names.map(name => [name, segments.filter(s => mentionsName(s.spokenText, name)).length])),
    repeatedPhrases: [...trigrams].filter(([, n]) => n > 1).map(([k, n]) => `${k} ×${n}`),
    voiceDirection: segments.map(s => s.delivery.match(/;\s*voice=([a-z+]+)/)?.[1] ?? null),
    script: segments.map(s => `${s.startSeconds.toFixed(1)}s  ${s.spokenText}`),
  };
}

// ---- saved after every step, so a failure keeps everything finished before it
const summaryFile = path.join(outRoot, "summary.json");
await mkdir(outRoot, { recursive: true });
const summary: { clips: Record<string, Record<string, unknown>>; overall?: unknown } = { clips: {} };
const save = () => writeFile(summaryFile, JSON.stringify(summary, null, 2));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

for (const clip of clips) {
  currentClip = clip.name;
  const entry: Record<string, unknown> = { status: "running", heldOut: Boolean(clip.heldOut), failures: [] };
  summary.clips[clip.name] = entry;
  const failures = entry.failures as Array<{ step: string; error: string }>;
  const dir = path.join(outRoot, clip.name);
  const workDir = path.join(dir, "work");
  const reports: unknown[] = [];
  const step = async <T>(name: string, work: () => Promise<T>): Promise<T | null> => {
    stage = name;
    try { return await work(); }
    catch (error) {
      failures.push({ step: name, error: errorText(error) });
      console.error(`[${clip.name}] ${name} failed: ${errorText(error)}`);
      return null;
    } finally {
      stage = "idle";
      await save();
      await writeFile(path.join(dir, "reports.json"), JSON.stringify(reports, null, 2)).catch(() => undefined);
    }
  };
  await mkdir(workDir, { recursive: true });
  const meta = await step("probe", () => probeVideo(clip.video));
  if (!meta) { entry.status = "failed"; await save(); continue; }
  const subject = { focusMode: clip.focusMode, playerName: clip.playerName ?? null, teamName: clip.teamName,
    playerRole: null, playerCue: null, focusNote: null };
  const language = commentaryLanguage(clip.language ?? "en");
  const names = suppliedNames(subject.playerName, subject.teamName);
  const onReport = (r: Record<string, unknown>) => { reports.push({ stage, ...r }); };
  entry.settings = { ...subject, personality: clip.personality, language, voiceId: clip.voiceId,
    freeClipLogoCheck: Boolean(clip.freeClipLogoCheck) };

  // ANALYSIS: as launched vs 5 fps.
  const see = (env: Record<string, string | undefined>) => withEnv(env, () =>
    seeClip({ ...subject, videoPath: clip.video, workDir, durationSeconds: meta.durationSeconds, onReport,
      personality: clip.personality, language, voiceId: clip.voiceId }));
  const launchEvents = await step("analysis (launch)", () => see(LAUNCH));
  const events = await step("analysis (5 fps)", () => see(NEW));
  const moments = (e: SportEvent[] | null) => e ? { goalTimes: goalTimesFromEvents(e), keyMomentTimes: keyMomentTimesFromEvents(e, subject) } : { unavailable: true };
  entry.analysis = { launch: moments(launchEvents), fiveFps: moments(events) };
  if (!events) { entry.status = "failed"; await save(); continue; }
  await writeFile(path.join(dir, "events.json"), JSON.stringify({ launch: launchEvents, fiveFps: events }, null, 2));

  // WRITING: both from the same (5 fps) analysis.
  // The new path: both commentators write from the 5 fps commentator analysis; Gemini judges.
  // The launch path: Claude alone with the launch brief, from the launch analysis.
  const write = (env: Record<string, string | undefined>, from: SportEvent[]) => withEnv(env, () => writeCommentary({ ...subject, events: from,
    durationSeconds: meta.durationSeconds, personality: clip.personality, language, voiceId: clip.voiceId, onReport,
    videoPath: clip.video, workDir }));
  const launchScript = await step("write (launch prompt)", () => write(LAUNCH, launchEvents ?? events));
  const newScript = await step("write (writing stage)", () => write(NEW, events));
  entry.scripts = {
    launchPrompt: launchScript ? scriptStats(launchScript, names) : { unavailable: true },
    writingStage: newScript ? scriptStats(newScript, names) : { unavailable: true },
  };
  // The two commentators and the judge, in their own words.
  const verdict = (reports as Array<Record<string, unknown>>).filter(r => r.stage === "judge" || r.stage === "commentators");
  entry.commentators = { telling: (events.find(e => e.kind === "telling")?.description) ?? null, verdict };
  await save();

  const voice = (segments: CommentarySegment[], env: Record<string, string | undefined>, label: string) => withEnv(env, async () => {
    const voiceDir = path.join(workDir, label);
    await mkdir(voiceDir, { recursive: true });
    return performCommentary({
      ...subject, segments, events, clipDuration: meta.durationSeconds, workDir: voiceDir,
      voiceId: clip.voiceId, personality: clip.personality, language,
      synthesize: request => generateSpeechWithTimestamps(request), voicePath: "line-by-line",
      rewrite: (previous, notes) => rewriteForTiming({ ...subject, previous, notes, events,
        durationSeconds: meta.durationSeconds, personality: clip.personality, language, voiceId: clip.voiceId, onReport,
        videoPath: clip.video, workDir }),
      probeDuration: probeAudioDuration, changeTempo: changeAudioTempo, measureLoudness: measureMaxVolumeDb, onReport,
    });
  });
  const mix = async (tracks: Awaited<ReturnType<typeof voice>>["tracks"], name: string) => {
    const planned = {
      name, seed: clip.name, video: clip.video, durationSeconds: meta.durationSeconds,
      freeClipLogoCheck: Boolean(clip.freeClipLogoCheck),
      goalTimes: goalTimesFromEvents(events), keyMomentTimes: keyMomentTimesFromEvents(events, subject),
      tracks: await Promise.all(tracks.map(async t => ({ path: t.path, startSeconds: t.startSeconds,
        durationSeconds: await probeAudioDuration(t.path), goalWordAt: t.goalWordAt, delivery: t.segment.delivery }))),
    };
    const file = path.join(workDir, `${name}-plan.json`);
    await writeFile(file, JSON.stringify(planned, null, 2));
    const { stdout } = await run("node", [path.resolve("test/quality/compare-crowd-mix.mjs"), dir, file],
      { maxBuffer: 32 * 1024 * 1024, cwd: path.resolve(".") });
    return JSON.parse(stdout).mixes as Record<string, unknown>;
  };

  // MIX: the launch script voiced as launched; that same voice track mixed three ways.
  if (launchScript) {
    const voiced = await step("voice (launch script, one goal take)", () => voice(launchScript, LAUNCH, "voice-launch"));
    const mixes = voiced ? await step("mix stages (same voice)", () => mix(voiced.tracks, `${clip.name}-same-voice`)) : null;
    entry.sameVoiceMixes = mixes ?? { unavailable: true };
  } else entry.sameVoiceMixes = { unavailable: true, reason: "no launch-prompt script" };

  // FULL: the new script, goal line voiced twice, final crowd.
  if (newScript) {
    const voiced = await step("voice (new script, two goal takes)", () => voice(newScript, NEW, "voice-new"));
    const mixes = voiced ? await step("mix (new script)", () => mix(voiced.tracks, `${clip.name}-new-script`)) : null;
    entry.newScriptFinalMix = mixes ? mixes.final : { unavailable: true };
    entry.realFootageLogoCheck = clip.freeClipLogoCheck
      ? { freeClip: mixes?.final ?? { unavailable: true }, paidControl: mixes?.["final-paid-control"] ?? { unavailable: true },
          note: "Local reference render; no account, grant row, payment, or Shotstack job is created." }
      : null;
  } else {
    entry.newScriptFinalMix = { unavailable: true, reason: "no writing-stage script" };
    entry.realFootageLogoCheck = clip.freeClipLogoCheck ? { unavailable: true } : null;
  }

  // Measured cost: what the launch path used vs what the new path used, per clip.
  const mine = usage.filter(u => u.clip === clip.name);
  const launchPath = mine.filter(u => /\(launch|one goal take/.test(u.stage));
  const newPath = mine.filter(u => /5 fps|writing stage|two goal takes/.test(u.stage));
  entry.usage = { launchPath: costOf(launchPath), newPath: costOf(newPath),
    byStage: Object.fromEntries([...new Set(mine.map(u => u.stage))].map(s => [s, costOf(mine.filter(u => u.stage === s))])) };
  entry.status = failures.length ? "partial" : "complete";
  await save();
}

// Overall, with the held-out clips reported separately.
const group = (heldOut: boolean) => {
  const entries = Object.values(summary.clips).filter(e => e.heldOut === heldOut);
  const goalsFound = (key: "launch" | "fiveFps") => entries.reduce((n, e) => n +
    (((e.analysis as Record<string, { goalTimes?: number[] }> | undefined)?.[key]?.goalTimes?.length) ?? 0), 0);
  const underCall = (stageName: string) => entries.flatMap(e => {
    const mixes = e.sameVoiceMixes as Record<string, { windows?: Record<string, { voiceOverCrowdDb: number | null }> }> | undefined;
    const value = mixes?.[stageName]?.windows?.["goal call (essential words)"]?.voiceOverCrowdDb;
    return typeof value === "number" ? [value] : [];
  });
  const mean = (values: number[]) => values.length ? +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(1) : null;
  return {
    clips: entries.length,
    goalsConfirmed: { launch: goalsFound("launch"), fiveFps: goalsFound("fiveFps") },
    voiceOverCrowdOnGoalCallDb: { steadyBed: mean(underCall("steady-bed")), final: mean(underCall("final")) },
    extraUsagePerClip: entries.map(e => ({ launch: (e.usage as { launchPath?: unknown })?.launchPath, new: (e.usage as { newPath?: unknown })?.newPath })),
  };
};
summary.overall = { tuningSet: group(false), heldOut: group(true) };
await save();
console.log(`Done: ${summaryFile}`);
