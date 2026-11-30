/**
 * PREMIUM COMMENTARY (the default; COMMENTARY_MODE=legacy is the rollback).
 *
 * Runs after payment:
 *   SEE     Gemini watches the clip with what the customer told us
 *           (premiumTimeline.ts). Not football → automatic refund.
 *   WRITE   Claude writes one connected script from that timeline
 *           (premiumWriter.ts).
 *   VOICE   ElevenLabs performs it in one take; real word timings put each
 *           essential call on its moment. At most 3 generations: one take,
 *           one rewrite using the measured timings, then line by line.
 *   CROWD   Continuous bed, a roar on confirmed goals, the writer's cues.
 *   CHECK   After Shotstack, Gemini watches and listens to the exact file.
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
  applyGoalCheck, buildTimeline, confirmedGoalTimes, goalCheckPrompt, goalCheckSchema, seePrompt, storySchema,
  timelineFromEvents, timelineToEvents, type SharedTimeline,
} from "./premiumTimeline";
import { crowdKinds, scriptToSegments, wordsPerSecond, writeCheckedScript, type CrowdKind } from "./premiumWriter";
import {
  buildOneTakeScript, GOAL_WORD_LEAD, GOAL_WORD_WINDOW, locatePhrases, mustCall,
  type Alignment, type OneTakeTrack,
} from "./oneTakeVoice";
import { goalCry } from "./goalPerformance";
import { getCommentaryVoicePerformance } from "./voiceCatalogue";
import { listenPrompt, listenSchema, listenVerdict, mustCallsFrom, reviewCopy } from "./premiumListen";
import { logger } from "./logger";

const execFileAsync = promisify(execFile);

export const SEE_MODEL = "gemini-3.8-flash";
export const WRITER_MODEL = () => process.env.COMMENTARY_WRITER_MODEL || "claude-sonnet-5-5";

export function simpleCommentaryEnabled(): boolean {
  return process.env.COMMENTARY_MODE !== "legacy";
}
export { crowdKinds, type CrowdKind };

/** Inline video limit is 8 MB; step quality down until the clip fits (30s clips always do). */
async function watchableCopy(videoPath: string, workDir: string): Promise<Buffer> {
  const out = path.join(workDir, "premium-watch.mp4");
  for (const [height, crf, audio] of [[720, 28, "96k"], [540, 30, "96k"], [432, 33, "64k"], [360, 36, "48k"]] as const) {
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
      "-vf", `fps=15,scale=-2:'min(${height},ih)'`, "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf),
      "-c:a", "aac", "-b:a", audio, "-movflags", "+faststart", out], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    const bytes = await readFile(out);
    if (bytes.length <= 7 * 1024 * 1024) {
      await rm(out, { force: true });
      return bytes;
    }
  }
  await rm(out, { force: true });
  throw new Error("PREMIUM_CLIP_TOO_LARGE_TO_WATCH");
}

const parseJson = (text: string): unknown =>
  JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim().replace(/^[^{]*/, "").replace(/[^}]*$/, ""));

async function askGemini(prompt: string, video: Buffer): Promise<unknown> {
  return resilientCall("gemini:premium", async (signal) => {
    const response = await ai.models.generateContent({
      model: SEE_MODEL,
      contents: [{ role: "user", parts: [
        { inlineData: { mimeType: "video/mp4", data: video.toString("base64") } },
        { text: prompt },
      ] }],
      config: { responseMimeType: "application/json", maxOutputTokens: 8192, abortSignal: signal },
    });
    return parseJson(response.text ?? "");
  }, { attempts: 3, timeoutMs: 120_000 });
}

async function askClaude(prompt: string): Promise<unknown> {
  return resilientCall("claude:premium", async (signal) => {
    const message = await anthropic.messages.create({
      model: WRITER_MODEL(), max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    }, { signal, timeout: 120_000, maxRetries: 0 });
    return parseJson(message.content.filter(b => b.type === "text").map(b => b.text).join("\n"));
  }, { attempts: 3, timeoutMs: 125_000 });
}

type Subject = {
  focusMode: CommentaryFocusMode;
  playerName: string | null;
  teamName: string | null;
  playerRole?: string | null;
  playerCue?: string | null;
  focusNote?: string | null;
};
type Report = (report: Record<string, unknown>) => void;

// -------------------------------------------------------------------- SEE

/** Gemini watches the clip. Returns the timeline as job events. Not football → NOT_FOOTBALL_REFUND. */
export async function seeClip(input: Subject & {
  videoPath: string; workDir: string; durationSeconds: number; onReport?: Report;
}): Promise<SportEvent[]> {
  const video = await watchableCopy(input.videoPath, input.workDir);
  const response = storySchema.parse(await askGemini(seePrompt({
    durationSeconds: input.durationSeconds, focusMode: input.focusMode,
    playerName: input.playerName, teamName: input.teamName, playerRole: input.playerRole ?? null,
    playerCue: input.playerCue ?? null, focusNote: input.focusNote ?? null,
  }), video));
  if (!response.isFootball || !response.moments.length) throw new Error("NOT_FOOTBALL_REFUND");
  let { timeline, unsureGoalTimes } = buildTimeline({
    response, durationSeconds: input.durationSeconds, focusMode: input.focusMode,
    playerName: input.playerName, teamName: input.teamName,
  });
  // One focused second look at a goal Gemini wasn't sure about.
  for (const at of unsureGoalTimes) {
    let verdict = null;
    try {
      verdict = goalCheckSchema.parse(await askGemini(goalCheckPrompt(at), video));
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Goal second look unavailable");
    }
    timeline = applyGoalCheck(timeline, at, verdict);
    input.onReport?.({ stage: "goal-second-look", at, verdict });
  }
  input.onReport?.({ stage: "timeline", timeline });
  return timelineToEvents(timeline);
}

function loadTimeline(events: SportEvent[], subject: Subject): SharedTimeline {
  const timeline = timelineFromEvents(events, subject);
  if (!timeline || !timeline.moments.length) throw new Error("NO_VERIFIED_FOOTBALL_ACTION");
  return timeline;
}

/** Confirmed goal times from the stored timeline, for the goal roar. */
export function goalTimesFromEvents(events: SportEvent[]): number[] {
  const timeline = timelineFromEvents(events, { focusMode: "team", playerName: null, teamName: null });
  return timeline ? confirmedGoalTimes(timeline) : [];
}

// ------------------------------------------------------------------ WRITE

export async function writeCommentary(input: Subject & {
  events: SportEvent[]; durationSeconds: number; personality: CommentaryPersonality;
  language: CommentaryLanguage; voiceId: string; onReport?: Report;
}): Promise<CommentarySegment[]> {
  const timeline = loadTimeline(input.events, input);
  const script = await writeCheckedScript({
    timeline, durationSeconds: input.durationSeconds, personality: input.personality,
    language: input.language, voiceId: input.voiceId, write: askClaude, onReport: input.onReport,
  });
  const segments = scriptToSegments(script, timeline, input.durationSeconds, input.language);
  if (!segments.length) throw new Error("NO_COMMENTARY_SEGMENTS");
  return segments;
}

// ------------------------------------------------------------------ VOICE

const CROWD_TAG = /;\s*crowd=(swell|ooh|roar|applause)@(-?\d+(?:\.\d+)?)/g;
const MUST_TAG = /;\s*must=[^;]*/g;
const isRequired = (segment: CommentarySegment) => mustCall(segment) !== null;

/** Strip internal tags before the voice sees the delivery note. */
export function voiceDelivery(delivery: string): string {
  return delivery.replace(CROWD_TAG, "").replace(MUST_TAG, "").trim();
}

export type VoicedTrack = OneTakeTrack;

/** Every essential call heard on its moment: the goal WORD within its window, other calls on their moment. */
export function essentialProblems(segments: CommentarySegment[], tracks: VoicedTrack[]): string[] {
  const problems: string[] = [];
  for (const segment of segments.filter(isRequired)) {
    const call = mustCall(segment)!;
    const track = tracks.find(t => t.segment.delivery === segment.delivery);
    if (!track) { problems.push(`The essential line for the ${call.kind} at ${call.at.toFixed(2)}s did not fit.`); continue; }
    if (call.kind === "goal") {
      const at = track.goalWordAt;
      if (at === undefined || at < call.at - 0.01 || at > call.at + GOAL_WORD_WINDOW) {
        problems.push(`The goal word must be heard between ${call.at.toFixed(2)}s and ${(call.at + GOAL_WORD_WINDOW).toFixed(2)}s${at === undefined ? "" : `; it was heard at ${at.toFixed(2)}s`}.`);
      }
    } else {
      const at = track.speechAt ?? track.startSeconds;
      if (at < call.at - 0.3 || at > call.at + 1) {
        problems.push(`The ${call.kind} call must start between ${(call.at - 0.3).toFixed(2)}s and ${(call.at + 1).toFixed(2)}s; it started at ${at.toFixed(2)}s.`);
      }
    }
  }
  return problems;
}

const MAX_TEMPO = 1.15;
const GAP = 0.1;
export type MeasuredLine = {
  segment: CommentarySegment; duration: number; path: string;
  /** Seconds from the start of the file to its first word and (goal lines) its goal word. */
  speechOffset: number; goalWordOffset?: number;
};

/**
 * Line-by-line placement: essential lines locked (goal word just after the
 * crossing; other calls on their moment); other lines wait a beat, speed up
 * at most 15%, or are left out. An essential line that cannot fit throws.
 */
export function placeLines(measured: MeasuredLine[], clipDuration: number):
  Array<{ index: number; startSeconds: number; tempo: number }> {
  const end = clipDuration - 0.05;
  const anchorStart = (m: MeasuredLine, tempo = 1) => {
    const call = mustCall(m.segment)!;
    return call.kind === "goal" && m.goalWordOffset !== undefined
      ? call.at + GOAL_WORD_LEAD - m.goalWordOffset / tempo
      : m.segment.startSeconds - m.speechOffset / tempo;
  };
  const anchors = measured.map((m, index) => ({ m, index })).filter(({ m }) => isRequired(m.segment));
  const placed: Array<{ index: number; startSeconds: number; tempo: number }> = [];
  let cursor = 0;
  for (const [index, m] of measured.entries()) {
    const nextAnchor = anchors.find(a => a.index > index);
    const limit = (nextAnchor ? anchorStart(nextAnchor.m) : end + GAP) - GAP;
    if (isRequired(m.segment)) {
      let start = anchorStart(m);
      let tempo = Math.max(1, m.duration / Math.max(0.01, limit - start));
      if (tempo > MAX_TEMPO || start < cursor - 0.01 || start < 0) throw new Error("PREMIUM_REQUIRED_CALL_DOES_NOT_FIT");
      start = anchorStart(m, tempo);
      placed.push({ index, startSeconds: Math.max(0, start), tempo: Math.round(tempo * 1000) / 1000 });
      cursor = start + m.duration / tempo + GAP;
      continue;
    }
    const start = Math.max(m.segment.startSeconds - m.speechOffset, cursor);
    if (start + m.speechOffset - m.segment.startSeconds > 1.25) continue;
    const room = limit - start;
    if (room <= 0 || m.duration / room > MAX_TEMPO) continue;
    const tempo = Math.max(1, m.duration / room);
    placed.push({ index, startSeconds: start, tempo: Math.round(tempo * 1000) / 1000 });
    cursor = start + m.duration / tempo + GAP;
  }
  return placed;
}

export type Synthesize = (input: {
  voiceId: string; text: string; personality: CommentaryPersonality; language: CommentaryLanguage;
}) => Promise<{ audio: Buffer; alignment: Alignment }>;

/** Line by line with word timings: the third and last generation. */
async function voiceLineByLine({
  segments, clipDuration, workDir, voiceId, personality, language, synthesize, probeDuration, changeTempo,
}: {
  segments: CommentarySegment[]; clipDuration: number; workDir: string; voiceId: string;
  personality: CommentaryPersonality; language: CommentaryLanguage; synthesize: Synthesize;
  probeDuration: (filePath: string) => Promise<number>;
  changeTempo: (input: string, output: string, factor: number) => Promise<void>;
}): Promise<VoicedTrack[]> {
  const { goalCallStyle } = getCommentaryVoicePerformance(voiceId);
  const measured: MeasuredLine[] = [];
  for (const [index, segment] of segments.entries()) {
    const { text, phrases } = buildOneTakeScript([segment], personality, goalCallStyle);
    const { audio, alignment } = await synthesize({ voiceId, text, personality, language });
    const filePath = path.join(workDir, `premium-line-${index}.mp3`);
    await writeFile(filePath, audio);
    const goalWord = mustCall(segment)?.kind === "goal" ? goalCry(phrases[0], language) : undefined;
    const timing = locatePhrases(alignment, phrases, [goalWord])?.[0];
    measured.push({ segment, path: filePath, duration: await probeDuration(filePath),
      speechOffset: timing?.speechStart ?? 0,
      ...(timing?.goalWordOffset !== undefined ? { goalWordOffset: timing.speechStart + timing.goalWordOffset } : {}) });
  }
  const tracks: VoicedTrack[] = [];
  for (const { index, startSeconds, tempo } of placeLines(measured, clipDuration)) {
    const m = measured[index];
    let trackPath = m.path;
    if (tempo > 1.001) {
      trackPath = path.join(workDir, `premium-line-${index}-fit.mp3`);
      await changeTempo(m.path, trackPath, tempo);
    }
    tracks.push({
      path: trackPath, startSeconds,
      speechAt: startSeconds + m.speechOffset / tempo,
      ...(m.goalWordOffset !== undefined ? { goalWordAt: startSeconds + m.goalWordOffset / tempo } : {}),
      segment: { ...m.segment, startSeconds, targetDurationSeconds: await probeDuration(trackPath) },
    });
  }
  return tracks;
}

/**
 * At most 3 voice generations per attempt:
 *   1. one continuous take — accepted if every line fits and every essential call is on its moment;
 *   2. otherwise Claude rewrites once with the measured timings, and the new script is taken again;
 *   3. otherwise line by line with essential lines locked.
 * If the essential calls still are not on their moments, the clip is not delivered.
 */
export async function performCommentary(input: Subject & {
  segments: CommentarySegment[]; events: SportEvent[]; clipDuration: number; workDir: string;
  voiceId: string; personality: CommentaryPersonality; language: CommentaryLanguage;
  synthesize: Synthesize;
  oneTake: (segments: CommentarySegment[], onPlan: Report) => Promise<VoicedTrack[] | null>;
  rewrite?: (previous: CommentarySegment[], notes: string[]) => Promise<CommentarySegment[]>;
  onNewScript?: (segments: CommentarySegment[]) => Promise<void>;
  probeDuration: (filePath: string) => Promise<number>;
  changeTempo: (input: string, output: string, factor: number) => Promise<void>;
  onReport?: Report;
}): Promise<{ tracks: VoicedTrack[]; segments: CommentarySegment[] }> {
  let segments = input.segments;
  const take = async (generation: number) => {
    const details: Record<string, unknown> = {};
    const tracks = await input.oneTake(segments, d => Object.assign(details, d));
    const dropped = Array.isArray(details.dropped) ? details.dropped.length : 0;
    const problems = tracks ? essentialProblems(segments, tracks) : [`The take could not be placed (${String(details.reason ?? "unknown")}).`];
    input.onReport?.({ stage: "voice", generation, method: "one-take", dropped, problems });
    return { tracks, problems, dropped, details };
  };

  // 1. One continuous take.
  const first = await take(1);
  if (first.tracks && !first.problems.length && first.dropped === 0) return { tracks: first.tracks, segments };

  // 2. One rewrite using the measured timings, then one more take.
  if (input.rewrite) {
    const pace = wordsPerSecond(input.language);
    const notes = [
      ...first.problems,
      ...(first.dropped ? [`${first.dropped} line(s) did not fit in their time when performed. Write fewer, punchier words so every line fits; this voice speaks at roughly ${pace} words per second here.`] : []),
      ...(first.tracks ?? []).map(t => `Measured: "${t.segment.spokenText}" took ${t.segment.targetDurationSeconds.toFixed(2)}s.`),
    ];
    try {
      segments = await input.rewrite(segments, notes);
      await input.onNewScript?.(segments);
      const second = await take(2);
      if (second.tracks && !second.problems.length) return { tracks: second.tracks, segments };
    } catch (error) {
      input.onReport?.({ stage: "voice", generation: 2, outcome: "rewrite_failed",
        errorName: error instanceof Error ? error.message : "UnknownError" });
    }
  } else if (first.tracks && !first.problems.length) {
    return { tracks: first.tracks, segments };
  }

  // 3. Line by line, essential lines locked.
  const tracks = await voiceLineByLine({ ...input, segments });
  const problems = essentialProblems(segments, tracks);
  input.onReport?.({ stage: "voice", generation: 3, method: "line-by-line", kept: tracks.length,
    lines: segments.length, problems });
  if (problems.length || !tracks.length) throw new Error("PREMIUM_REQUIRED_CALL_DOES_NOT_FIT");
  return { tracks, segments };
}

/** Rewrite hook for the voice stage: same writer, same timeline, measured timing as the reason. */
export async function rewriteForTiming(input: Subject & {
  previous: CommentarySegment[]; notes: string[]; events: SportEvent[]; durationSeconds: number;
  personality: CommentaryPersonality; language: CommentaryLanguage; voiceId: string; onReport?: Report;
}): Promise<CommentarySegment[]> {
  const timeline = loadTimeline(input.events, input);
  const script = await writeCheckedScript({
    timeline, durationSeconds: input.durationSeconds, personality: input.personality, language: input.language,
    voiceId: input.voiceId, write: askClaude, onReport: input.onReport,
    revision: { previous: input.previous.map(s => ({ startSeconds: s.startSeconds, text: s.spokenText })), notes: input.notes },
  });
  return scriptToSegments(script, timeline, input.durationSeconds, input.language);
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
 * Roars at every confirmed goal (from the timeline, so they can never be
 * lost), plus the writer's cues where they don't clash.
 */
export function crowdCuesFromTracks(
  tracks: Array<{ startSeconds: number; segment: CommentarySegment }>,
  clipDuration: number,
  goalTimes: number[] = [],
): CrowdCue[] {
  const writer: Array<{ kind: CrowdKind; start: number }> = [];
  for (const track of tracks) {
    for (const match of track.segment.delivery.matchAll(CROWD_TAG)) {
      const kind = match[1] as CrowdKind;
      if (kind === "roar") continue; // goal roars come from the timeline only
      writer.push({ kind, start: Math.max(0, track.startSeconds + Number(match[2])) });
    }
  }
  const roars = [...goalTimes].sort((a, b) => a - b).filter((t, i, all) => i === 0 || t - all[i - 1] >= 2)
    .map(start => ({ kind: "roar" as CrowdKind, start }));
  const others = writer.sort((a, b) => a.start - b.start)
    .filter(c => !roars.some(r => c.start > r.start - 0.5 && c.start < r.start + 4))
    .filter(c => !(c.kind === "swell" && roars.some(r => r.start > c.start && r.start - c.start < 1)))
    .filter((c, i, all) => i === 0 || !(all[i - 1].kind === c.kind && c.start - all[i - 1].start < 1.5));
  return [...roars, ...others]
    .filter(c => c.start < clipDuration - 0.3)
    .map(c => {
      const shape = crowdShape[c.kind];
      const nextRoar = roars.find(r => r.start > c.start)?.start ?? Infinity;
      const seconds = c.kind === "swell" ? Math.min(shape.seconds, nextRoar - c.start + 0.3) : shape.seconds;
      return { kind: c.kind, startSeconds: c.start, gain: shape.gain,
        durationSeconds: Math.max(0.5, Math.min(seconds, clipDuration - c.start)) };
    })
    .sort((a, b) => a.startSeconds - b.startSeconds)
    .slice(0, 8);
}

// ------------------------------------------------------------ FINAL CHECK

/**
 * Gemini watches and listens to the exact file the customer will receive and
 * compares what is heard with the essential moments. Null = the check itself
 * was unavailable (logged; a provider outage does not fail a paid clip).
 */
export async function listenToFinishedClip(
  videoPath: string, workDir: string, segments: CommentarySegment[],
): Promise<{ pass: boolean; problems: string[]; transcript: string } | null> {
  try {
    const calls = mustCallsFrom(segments);
    const result = listenSchema.parse(await askGemini(listenPrompt(calls), await reviewCopy(videoPath, workDir)));
    return { ...listenVerdict(result, calls), transcript: result.transcript };
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Final check unavailable");
    return null;
  }
}
