/**
 * Run real clips through the commentary engine end to end (Preview only):
 * Gemini watches, then commentates from its own notes, the voice with
 * fit-to-clip, the final crowd mix (the local soundtrack the customer hears).
 * Nothing is saved to a job, charged, or rendered by Shotstack.
 *
 * Run from artifacts/api-server:
 *   node scripts/run-script.mjs scripts/engine-run.ts <clips.json> <out-dir>
 * clips.json: [{ "name": "peter-playful", "video": "/path/clip.mp4", "focusMode": "player",
 *   "playerName": "Peter", "teamName": "Rangers", "personality": "hilarious", "language": "en", "voiceId": "..." }]
 * Optional prices (USD): GEMINI_INPUT_USD_PER_M, GEMINI_OUTPUT_USD_PER_M, ELEVENLABS_USD_PER_1K_CHARS.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CommentaryPersonality } from "@workspace/db";
import { generateSpeechWithTimestamps } from "../src/lib/commentaryAi";
import { commentate, recommentateToFit } from "../src/lib/commentaryEngine";
import { commentaryLanguage } from "../src/lib/commentaryLanguage";
import { changeAudioTempo, measureMaxVolumeDb, probeAudioDuration, probeVideo } from "../src/lib/mediaTools";
import { onProviderUsage, type ProviderUsage } from "../src/lib/providerUsage";
import { goalTimesFromEvents, performCommentary } from "../src/lib/simpleCommentary";

const run = promisify(execFile);
const [clipsFile, outArg] = process.argv.slice(2);
if (!clipsFile || !outArg) throw new Error("Usage: engine-run.ts <clips.json> <out-dir>");
const outRoot = path.resolve(outArg);
type Clip = { name: string; video: string; focusMode: "team" | "player"; playerName?: string | null; teamName: string;
  playerRole?: string | null; playerCue?: string | null; focusNote?: string | null;
  personality: CommentaryPersonality; language?: string; voiceId: string };
const clips = JSON.parse(await readFile(clipsFile, "utf8")) as Clip[];

let current = "";
const usage: Array<ProviderUsage & { clip: string }> = [];
onProviderUsage(u => { usage.push({ ...u, clip: current }); });
const price = (name: string) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : null; };
function cost(items: typeof usage) {
  let gIn = 0, gOut = 0, cIn = 0, cOut = 0, chars = 0;
  for (const u of items) {
    if (u.provider === "gemini") { gIn += u.inputTokens; gOut += u.outputTokens + u.thinkingTokens; }
    if (u.provider === "claude") { cIn += u.inputTokens; cOut += u.outputTokens; }
    if (u.provider === "elevenlabs") chars += u.characters;
  }
  const gi = price("GEMINI_INPUT_USD_PER_M"), go = price("GEMINI_OUTPUT_USD_PER_M"), el = price("ELEVENLABS_USD_PER_1K_CHARS");
  return { geminiInputTokens: gIn, geminiOutputTokens: gOut, claudeInputTokens: cIn, claudeOutputTokens: cOut, elevenLabsCharacters: chars,
    claudeUsd: +(cIn / 1e6 * 2 + cOut / 1e6 * 10).toFixed(4),
    geminiUsd: gi && go ? +(gIn / 1e6 * gi + gOut / 1e6 * go).toFixed(4) : "set GEMINI_*_USD_PER_M",
    elevenLabsUsd: el ? +(chars / 1000 * el).toFixed(4) : "set ELEVENLABS_USD_PER_1K_CHARS" };
}

await mkdir(outRoot, { recursive: true });
const summary: Record<string, unknown> = {};
const save = () => writeFile(path.join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
for (const clip of clips) {
  current = clip.name;
  const dir = path.join(outRoot, clip.name);
  const workDir = path.join(dir, "work");
  await mkdir(workDir, { recursive: true });
  const reports: Array<Record<string, unknown>> = [];
  const entry: Record<string, unknown> = { status: "running" };
  summary[clip.name] = entry;
  try {
    const meta = await probeVideo(clip.video);
    const input = { focusMode: clip.focusMode, playerName: clip.playerName ?? null, teamName: clip.teamName,
      playerRole: clip.playerRole ?? null, playerCue: clip.playerCue ?? null, focusNote: clip.focusNote ?? null,
      personality: clip.personality, language: commentaryLanguage(clip.language ?? "en"), voiceId: clip.voiceId,
      durationSeconds: meta.durationSeconds, videoPath: clip.video, workDir, onReport: (r: Record<string, unknown>) => { reports.push(r); } };
    const { events, segments } = await commentate(input);
    const voiced = await performCommentary({
      ...input, segments, events, clipDuration: meta.durationSeconds,
      synthesize: request => generateSpeechWithTimestamps(request), voicePath: "line-by-line",
      rewrite: (previous, notes) => recommentateToFit({ ...input, previous, notes, events }),
      fitRewrites: 3, relaxedFinal: true, requireNames: false,
      probeDuration: probeAudioDuration, changeTempo: changeAudioTempo, measureLoudness: measureMaxVolumeDb,
      onReport: input.onReport,
    });
    const plan = { name: clip.name, seed: clip.name, video: clip.video, durationSeconds: meta.durationSeconds,
      goalTimes: goalTimesFromEvents(events), keyMomentTimes: [],
      tracks: await Promise.all(voiced.tracks.map(async t => ({ path: t.path, startSeconds: t.startSeconds,
        durationSeconds: await probeAudioDuration(t.path), goalWordAt: t.goalWordAt, delivery: t.segment.delivery }))) };
    const planFile = path.join(workDir, "plan.json");
    await writeFile(planFile, JSON.stringify(plan, null, 2));
    const { stdout } = await run("node", [path.resolve("test/quality/compare-crowd-mix.mjs"), dir, planFile], { maxBuffer: 32 * 1024 * 1024 });
    const mixes = JSON.parse(stdout).mixes as Record<string, { video: string }>;
    Object.assign(entry, {
      status: "complete",
      video: path.join(dir, mixes.final.video),
      commentary: voiced.segments.map(s => `${s.startSeconds.toFixed(1)}s  ${s.spokenText}`),
      notes: reports.find(r => r.stage === "watch")?.notes ?? null,
      firstDraft: reports.find(r => r.stage === "commentate")?.lines ?? null,
      goals: goalTimesFromEvents(events),
      voice: reports.filter(r => r.stage === "voice"),
    });
  } catch (error) {
    Object.assign(entry, { status: "failed", error: error instanceof Error ? error.message : String(error) });
  }
  const clipUsage = usage.filter(u => u.clip === clip.name);
  entry.usage = clipUsage;
  reports.push(...clipUsage.map(u => ({ stage: "usage", ...u })));
  entry.cost = cost(clipUsage);
  await writeFile(path.join(dir, "reports.json"), JSON.stringify(reports, null, 2));
  await save();
  const writerModels = clipUsage
    .filter(u => u.provider === "gemini" && (u.purpose === "commentate" || u.purpose === "recommentate"))
    .map(u => `${u.purpose}:${u.model}`);
  console.log(`[engine-run] ${clip.name} ${String(entry.status)} writer=${writerModels.join(",") || "not-recorded"}`);
}
console.log(`Done: ${path.join(outRoot, "summary.json")}`);
