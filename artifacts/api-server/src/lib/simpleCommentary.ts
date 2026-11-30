/**
 * PREMIUM COMMENTARY (the default). Set COMMENTARY_MODE=legacy to restore the
 * old multi-stage pipeline.
 *
 *   1. SEE      Gemini watches the clip; merged with the frame analysis into
 *               one shared timeline (premiumTimeline.ts).
 *   2. WRITE    Claude performs freely from that timeline; three drafts, the
 *               best one chosen (premiumWriter.ts).
 *   3. CHECK    Every goal called as it goes in, the star's moment called,
 *               names spoken, nothing invented, lines fit; else rewritten.
 *   4. PERFORM  ElevenLabs voices every word as written; must-call lines are
 *               locked to their moments and verified on the measured audio.
 *   5. CROWD    Continuous bed + guaranteed goal roar + the writer's cues.
 */
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ai } from "@workspace/integrations-gemini-ai";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import type {
  CommentaryFocusMode, CommentaryPersonality, CommentarySegment, SportEvent,
} from "@workspace/db";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { resilientCall } from "./providerResilience";
import {
  applyGoalCheck, buildSharedTimeline, disputedGoals, goalCheckPrompt, goalCheckSchema, seePrompt, storySchema,
  type StoryResponse,
} from "./premiumTimeline";
import { crowdKinds, scriptToSegments, writeCheckedScript, writerPrompt, type CrowdKind } from "./premiumWriter";
import { logger } from "./logger";
import { listenPrompt, listenSchema, listenVerdict, mustCallsFrom, reviewCopy } from "./premiumListen";

const execFileAsync = promisify(execFile);

export const SEE_MODEL = "gemini-3.8-flash";
/** Writer: "claude" (default) or "gemini" (watches the video while writing). */
export const writerProvider = () => (process.env.COMMENTARY_WRITER === "gemini" ? "gemini" : "claude");
export const writerModel = () => process.env.COMMENTARY_WRITER_MODEL ||
  (writerProvider() === "gemini" ? SEE_MODEL : "claude-sonnet-5-5");

export function simpleCommentaryEnabled(): boolean {
  return process.env.COMMENTARY_MODE !== "legacy";
}
export { crowdKinds, type CrowdKind };

/** A small preview copy keeps the inline request well under provider limits. */
async function previewCopy(videoPath: string, workDir: string): Promise<Buffer> {
  const out = path.join(workDir, "premium-preview.mp4");
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
    "-vf", "fps=15,scale='min(720,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
    "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  const bytes = await readFile(out);
  await rm(out, { force: true });
  if (bytes.length > 15 * 1024 * 1024) throw new Error("PREMIUM_PREVIEW_TOO_LARGE");
  return bytes;
}

const parseJson = (text: string): unknown =>
  JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim().replace(/^[^{]*/, "").replace(/[^}]*$/, ""));

async function askGemini(prompt: string, video: Buffer | null, temperature: number): Promise<unknown> {
  return resilientCall("gemini:premium", async (signal) => {
    const response = await ai.models.generateContent({
      model: writerProvider() === "gemini" && video ? writerModel() : SEE_MODEL,
      contents: [{ role: "user", parts: [
        ...(video ? [{ inlineData: { mimeType: "video/mp4", data: video.toString("base64") } }] : []),
        { text: prompt },
      ] }],
      config: { responseMimeType: "application/json", maxOutputTokens: 8192, temperature, abortSignal: signal },
    });
    return parseJson(response.text ?? "");
  }, { attempts: 3, timeoutMs: 120_000 });
}

async function askClaude(prompt: string, temperature: number): Promise<unknown> {
  return resilientCall("claude:premium", async (signal) => {
    const message = await anthropic.messages.create({
      model: writerModel(), max_tokens: 4096, temperature,
      messages: [{ role: "user", content: prompt }],
    }, { signal, timeout: 120_000, maxRetries: 0 });
    return parseJson(message.content.filter(b => b.type === "text").map(b => b.text).join("\n"));
  }, { attempts: 3, timeoutMs: 125_000 });
}

export async function writeCommentaryFromVideo(input: {
  videoPath: string;
  workDir: string;
  durationSeconds: number;
  personality: CommentaryPersonality;
  focusMode: CommentaryFocusMode;
  playerName: string | null;
  teamName: string | null;
  playerRole?: string | null;
  playerCue?: string | null;
  language: CommentaryLanguage;
  voiceId: string;
  focusNote: string | null;
  events: SportEvent[];
  onReport?: (report: Record<string, unknown>) => void;
}): Promise<CommentarySegment[]> {
  const video = await previewCopy(input.videoPath, input.workDir);

  // 1. SEE — free watching, then one shared timeline.
  let story: StoryResponse | null = null;
  try {
    story = storySchema.parse(await askGemini(seePrompt({
      durationSeconds: input.durationSeconds, focusMode: input.focusMode,
      playerName: input.playerName, teamName: input.teamName,
      playerRole: input.playerRole ?? null, playerCue: input.playerCue ?? null,
      focusNote: input.focusNote, events: input.events,
    }), video, 0.4));
  } catch (error) {
    // The frame analysis still gives a usable timeline.
    logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Premium story unavailable; using frame analysis");
  }
  const timeline = buildSharedTimeline({
    response: story, events: input.events, durationSeconds: input.durationSeconds,
    focusMode: input.focusMode, playerName: input.playerName, teamName: input.teamName,
  });
  // Second look at any goal only one analysis saw: never miss a real goal,
  // never announce a false one.
  for (const goal of disputedGoals(timeline)) {
    let verdict = null;
    try {
      verdict = goalCheckSchema.parse(await askGemini(goalCheckPrompt(goal.atSeconds), video, 0));
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Goal second look unavailable; keeping goal");
    }
    applyGoalCheck(timeline, goal.id, verdict);
    input.onReport?.({ stage: "goal-check", at: goal.atSeconds, verdict });
  }
  input.onReport?.({ stage: "timeline", timeline });
  if (!timeline.moments.length) throw new Error("NO_VERIFIED_FOOTBALL_ACTION");

  // 2–3. WRITE and CHECK.
  const script = await writeCheckedScript({
    timeline, durationSeconds: input.durationSeconds, personality: input.personality,
    language: input.language, voiceId: input.voiceId,
    write: prompt => writerProvider() === "gemini" ? askGemini(prompt, video, 1) : askClaude(prompt, 1),
    judge: prompt => writerProvider() === "gemini" ? askGemini(prompt, null, 0) : askClaude(prompt, 0),
    onReport: report => input.onReport?.({ writer: `${writerProvider()}:${writerModel()}`, ...report }),
  });
  input.onReport?.({ stage: "script", script });
  const segments = scriptToSegments(script, timeline, input.durationSeconds, input.language);
  if (!segments.length) throw new Error("NO_COMMENTARY_SEGMENTS");
  return segments;
}
export { writerPrompt };

// ---------------------------------------------------------------- PERFORM

const MUST_TAG = /;\s*must=([\w-]+)/g;
const CROWD_TAG = /;\s*crowd=(swell|ooh|roar|applause)@(-?\d+(?:\.\d+)?)/g;
const isRequired = (segment: CommentarySegment) => /;\s*must=/.test(segment.delivery);

/** Strip internal tags before the text-to-speech request sees the delivery note. */
export function voiceDelivery(delivery: string): string {
  return delivery.replace(CROWD_TAG, "").replace(MUST_TAG, "").trim();
}

const MAX_TEMPO = 1.15;
const GAP = 0.1;

export type PlacedLine = { index: number; startSeconds: number; tempo: number };

/**
 * Must-call lines are locked to their written moment. Other lines fit around
 * them: they may wait a beat, or be gently sped up (≤15%), else they are left
 * out. A must-call line is never moved, dropped or cut; if one cannot fit,
 * this throws so the clip is not delivered incomplete.
 */
export function placeLines(
  measured: Array<{ segment: CommentarySegment; duration: number }>,
  clipDuration: number,
): PlacedLine[] {
  const end = clipDuration - 0.05;
  const anchors = measured.map((m, index) => ({ ...m, index })).filter(m => isRequired(m.segment));
  for (const [i, anchor] of anchors.entries()) {
    const limit = (anchors[i + 1]?.segment.startSeconds ?? end + GAP) - GAP;
    if (anchor.segment.startSeconds + anchor.duration / MAX_TEMPO > limit + 0.001) {
      throw new Error("PREMIUM_REQUIRED_CALL_DOES_NOT_FIT");
    }
  }
  const placed: PlacedLine[] = [];
  let cursor = 0;
  for (const [index, { segment, duration }] of measured.entries()) {
    const nextAnchor = anchors.find(a => a.index > index);
    const limit = (nextAnchor?.segment.startSeconds ?? end + GAP) - GAP;
    if (isRequired(segment)) {
      const tempo = Math.max(1, duration / Math.max(0.01, limit - segment.startSeconds));
      placed.push({ index, startSeconds: segment.startSeconds, tempo: Math.round(tempo * 1000) / 1000 });
      cursor = segment.startSeconds + duration / tempo + GAP;
      continue;
    }
    const start = Math.max(segment.startSeconds, cursor);
    if (start - segment.startSeconds > 1.25) continue;
    const room = limit - start;
    if (room <= 0 || duration / room > MAX_TEMPO) continue;
    const tempo = Math.max(1, duration / room);
    placed.push({ index, startSeconds: start, tempo: Math.round(tempo * 1000) / 1000 });
    cursor = start + duration / tempo + GAP;
  }
  return placed;
}

export type SimpleTrack = { path: string; startSeconds: number; segment: CommentarySegment };

/**
 * One continuous take passes only if every must-call line survived and its
 * speech starts on its moment (the piece may begin with a short breath).
 */
export function oneTakeKeepsMustCalls(segments: CommentarySegment[], tracks: SimpleTrack[]): boolean {
  return segments.filter(isRequired).every(segment => tracks.some(track =>
    track.segment.delivery === segment.delivery &&
    Math.abs(track.startSeconds - segment.startSeconds) <= 0.35));
}

export async function voiceSimpleLines({
  segments, clipDuration, workDir, speak, probeDuration, changeTempo, oneTake, onReport,
}: {
  segments: CommentarySegment[];
  clipDuration: number;
  workDir: string;
  speak: (segment: CommentarySegment) => Promise<Buffer>;
  probeDuration: (filePath: string) => Promise<number>;
  changeTempo: (input: string, output: string, factor: number) => Promise<void>;
  /** Preferred: the whole call as one continuous performance. Null = not placeable. */
  oneTake?: () => Promise<SimpleTrack[] | null>;
  onReport?: (report: Record<string, unknown>) => void;
}): Promise<SimpleTrack[]> {
  if (oneTake) {
    try {
      const tracks = await oneTake();
      if (tracks && oneTakeKeepsMustCalls(segments, tracks)) {
        onReport?.({ stage: "voice", method: "one-take", lines: segments.length, kept: tracks.length });
        return tracks;
      }
      onReport?.({ stage: "voice", method: "one-take", outcome: tracks ? "must_call_moved" : "not_placeable" });
    } catch (error) {
      onReport?.({ stage: "voice", method: "one-take", outcome: "failed",
        errorName: error instanceof Error ? error.name : "UnknownError" });
    }
  }
  const measured: Array<{ segment: CommentarySegment; duration: number; path: string }> = [];
  for (const [index, segment] of segments.entries()) {
    const filePath = path.join(workDir, `premium-line-${index}.mp3`);
    await writeFile(filePath, await speak({ ...segment, delivery: voiceDelivery(segment.delivery) }));
    measured.push({ segment, path: filePath, duration: await probeDuration(filePath) });
  }
  const placed = placeLines(measured, clipDuration);
  const tracks: SimpleTrack[] = [];
  for (const { index, startSeconds, tempo } of placed) {
    let trackPath = measured[index].path;
    if (tempo > 1.001) {
      trackPath = path.join(workDir, `premium-line-${index}-fit.mp3`);
      await changeTempo(measured[index].path, trackPath, tempo);
    }
    const duration = await probeDuration(trackPath);
    tracks.push({ path: trackPath, startSeconds,
      segment: { ...measured[index].segment, startSeconds, targetDurationSeconds: duration } });
  }
  // Verify on the real audio: every must-call line present, on its moment, inside the clip.
  for (const segment of segments.filter(isRequired)) {
    const track = tracks.find(t => t.segment.spokenText === segment.spokenText && t.startSeconds === segment.startSeconds);
    if (!track || track.startSeconds + track.segment.targetDurationSeconds > clipDuration - 0.02) {
      throw new Error("PREMIUM_REQUIRED_CALL_MISSING_FROM_AUDIO");
    }
  }
  onReport?.({ stage: "voice", method: "per-line", lines: segments.length, kept: tracks.length,
    left_out: segments.length - tracks.length, tempos: placed.map(p => p.tempo) });
  if (!tracks.length) throw new Error("VOICE_NO_LINES_FIT");
  return tracks;
}

// ------------------------------------------------------------------ CROWD

export type CrowdCue = { kind: CrowdKind; startSeconds: number; gain: number; durationSeconds: number };

const crowdShape: Record<CrowdKind, { gain: number; seconds: number }> = {
  swell: { gain: 0.45, seconds: 3 },
  ooh: { gain: 0.6, seconds: 2 },
  roar: { gain: 0.95, seconds: 6 },
  applause: { gain: 0.6, seconds: 3.5 },
};

/**
 * Crowd cues at their real moments (following where each line was placed),
 * merged with the event-derived goal reactions so a goal roar can never be
 * lost. Writer cues that would clash with a roar are skipped, not stacked.
 */
export function crowdCuesFromTracks(
  tracks: Array<{ startSeconds: number; segment: CommentarySegment }>,
  clipDuration: number,
  eventGoalTimes: number[] = [],
): CrowdCue[] {
  const raw: Array<{ kind: CrowdKind; start: number }> = [];
  for (const track of tracks) {
    for (const match of track.segment.delivery.matchAll(CROWD_TAG)) {
      raw.push({ kind: match[1] as CrowdKind, start: Math.max(0, track.startSeconds + Number(match[2])) });
    }
  }
  for (const time of eventGoalTimes) {
    if (!raw.some(c => c.kind === "roar" && Math.abs(c.start - time) < 1.5)) raw.push({ kind: "roar", start: time });
  }
  const roars = raw.filter(c => c.kind === "roar").sort((a, b) => a.start - b.start)
    .filter((c, i, all) => i === 0 || c.start - all[i - 1].start >= 2);
  const others = raw.filter(c => c.kind !== "roar").sort((a, b) => a.start - b.start)
    .filter(c => !roars.some(r => c.start > r.start - 0.5 && c.start < r.start + 4))
    .filter(c => !(c.kind === "swell" && roars.some(r => r.start > c.start && r.start - c.start < 1)))
    .filter((c, i, all) => i === 0 || !(all[i - 1].kind === c.kind && c.start - all[i - 1].start < 1.5));
  return [...roars, ...others]
    .filter(c => c.start < clipDuration - 0.3)
    .map(c => {
      const shape = crowdShape[c.kind];
      // A swell that runs into a roar hands over to it.
      const nextRoar = roars.find(r => r.start > c.start)?.start ?? Infinity;
      const seconds = c.kind === "swell" ? Math.min(shape.seconds, nextRoar - c.start + 0.3) : shape.seconds;
      return { kind: c.kind, startSeconds: c.start, gain: shape.gain,
        durationSeconds: Math.max(0.5, Math.min(seconds, clipDuration - c.start)) };
    })
    .sort((a, b) => a.startSeconds - b.startSeconds)
    .slice(0, 8);
}

// ----------------------------------------------------------------- LISTEN

/**
 * The video model watches and listens to the finished mix. Returns the
 * verdict, or null if the check itself is unavailable (a provider outage
 * must not fail a paid clip that already passed every other check).
 */
export async function listenToFinishedClip(
  videoPath: string, workDir: string, tracks: Array<{ startSeconds: number; segment: CommentarySegment }>,
): Promise<{ pass: boolean; problems: string[]; transcript: string } | null> {
  try {
    const mustCalls = mustCallsFrom(tracks);
    const result = listenSchema.parse(await askGemini(listenPrompt(mustCalls), await reviewCopy(videoPath, workDir), 0));
    return { ...listenVerdict(result, mustCalls), transcript: result.transcript };
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Listening check unavailable");
    return null;
  }
}
