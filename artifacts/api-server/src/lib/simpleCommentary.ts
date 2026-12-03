/**
 * PREMIUM COMMENTARY (the default; COMMENTARY_MODE=legacy is the rollback).
 *
 * Runs after payment:
 *   SEE     Gemini watches the clip with what the customer told us
 *           (premiumTimeline.ts). Not football → no commentary (no refund).
 *   WRITE   Claude writes one connected script from that timeline
 *           (premiumWriter.ts).
 *   VOICE   ElevenLabs performs it in one take; real word timings put each
 *           essential call on its moment. At most 3 generations: one take,
 *           one rewrite using the measured timings, then line by line.
 *   CROWD   Continuous bed, a roar on confirmed goals, the writer's cues.
 *   CHECK   After Shotstack, Gemini watches and listens to the exact file.
 */
import { execFile } from "node:child_process";
import { z } from "zod/v4";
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
import { craftGuidanceEnabled, crowdKinds, scriptToSegments, writeCheckedScript, type CrowdKind, type Script } from "./premiumWriter";
import {
  buildOneTakeScript, GOAL_WORD_LEAD, GOAL_WORD_WINDOW, locatePhrases, mustCall, SILENT_DB,
  type Alignment, type OneTakeTrack,
} from "./oneTakeVoice";
import { goalCry } from "./goalPerformance";
import { mentionsName, suppliedNames } from "./commentaryPersonalisation";
import { getCommentaryVoicePerformance, voicePace } from "./voiceCatalogue";
import { listenPrompt, listenSchema, listenVerdict, mustCallsFrom, reviewCopy } from "./premiumListen";
import { logger } from "./logger";
import { placedAudioTimingEvidence } from "./voiceTimingEvidence";
import { recordProviderUsage } from "./providerUsage";
import { callBrief, judgeBrief, watchBrief, type TeamSheetInput } from "./commentaryBriefs";

const execFileAsync = promisify(execFile);

export const SEE_MODEL = "gemini-3.8-flash";
/** The commentator: Gemini's top model writes; watching stays on the fast model. */
export const WRITE_MODEL = () => process.env.COMMENTARY_WRITE_MODEL || "gemini-3.8-pro";
export const WRITER_MODEL = () => process.env.COMMENTARY_WRITER_MODEL || "claude-sonnet-5-5";

export function simpleCommentaryEnabled(): boolean {
  return process.env.COMMENTARY_MODE !== "legacy";
}
export { crowdKinds, type CrowdKind };

/** Inline video limit is 8 MB; step quality down until the clip fits (30s clips always do). */
export async function watchableCopy(videoPath: string, workDir: string): Promise<Buffer> {
  const out = path.join(workDir, "premium-watch.mp4");
  for (const [height, crf, audio] of [[1080, 26, "96k"], [720, 28, "96k"], [540, 30, "96k"], [432, 33, "64k"], [360, 36, "48k"]] as const) {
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

/**
 * How closely Gemini watches (frames per second; its default is about 1).
 * Goal timing works to fractions of a second, so it needs more than 1 fps.
 */
export const WATCH_FPS = { see: 10, goalCheck: 10, finalCheck: 5 } as const;

export async function askGemini(prompt: string, video: Buffer, fps: number, purpose = "watch", model = SEE_MODEL): Promise<unknown> {
  try {
    return await askGeminiModel(prompt, video, fps, purpose, model);
  } catch (error) {
    // A model that isn't available on this account must never fail a clip: fall back to the fast model.
    const message = error instanceof Error ? error.message : String(error);
    if (model !== SEE_MODEL && /model|not found|404|unsupported|permission/i.test(message)) {
      logger.warn({ model, errorName: error instanceof Error ? error.name : "UnknownError" }, "Model unavailable; using the fast model");
      return askGeminiModel(prompt, video, fps, purpose, SEE_MODEL);
    }
    throw error;
  }
}

async function askGeminiModel(prompt: string, video: Buffer, fps: number, purpose: string, model: string): Promise<unknown> {
  return resilientCall("gemini:premium", async (signal) => {
    const response = await ai.models.generateContent({
      model,
      contents: [{ role: "user", parts: [
        // GEMINI_WATCH_FPS=default watches as launched (comparison only).
        { inlineData: { mimeType: "video/mp4", data: video.toString("base64") },
          ...(process.env.GEMINI_WATCH_FPS === "default" ? {} : { videoMetadata: { fps } }) },
        { text: prompt },
      ] }],
      config: { responseMimeType: "application/json", maxOutputTokens: 24576, abortSignal: signal },
    });
    const usage = response.usageMetadata;
    recordProviderUsage({ provider: "gemini", model, purpose,
      inputTokens: usage?.promptTokenCount ?? 0, outputTokens: usage?.candidatesTokenCount ?? 0,
      thinkingTokens: usage?.thoughtsTokenCount ?? 0 });
    return parseJson(response.text ?? "");
  }, { attempts: 3, timeoutMs: 120_000 });
}

export async function askClaude(prompt: string): Promise<unknown> {
  return resilientCall("claude:premium", async (signal) => {
    const message = await anthropic.messages.create({
      // Room for the writer's thinking (draft, critique, improve) plus the script.
      model: WRITER_MODEL(), max_tokens: 16000,
      messages: [{ role: "user", content: prompt }],
    }, { signal, timeout: 120_000, maxRetries: 0 });
    recordProviderUsage({ provider: "claude", model: WRITER_MODEL(), purpose: "write",
      inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0 });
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

/** Gemini watches the clip. Returns the timeline as job events. Not football → NOT_FOOTBALL (no commentary, no refund). */
export async function seeClip(input: Subject & {
  videoPath: string; workDir: string; durationSeconds: number; onReport?: Report;
  /** With the customer's style, language and voice, Gemini watches as the commentator it will be. */
  personality?: CommentaryPersonality; language?: CommentaryLanguage; voiceId?: string;
}): Promise<SportEvent[]> {
  const video = await watchableCopy(input.videoPath, input.workDir);
  const asCommentator = craftGuidanceEnabled() && input.personality && input.language && input.voiceId;
  const prompt = asCommentator
    ? watchBrief(sheetFor({ ...input, personality: input.personality!, language: input.language!, voiceId: input.voiceId! }))
    : seePrompt({
      durationSeconds: input.durationSeconds, focusMode: input.focusMode,
      playerName: input.playerName, teamName: input.teamName, playerRole: input.playerRole ?? null,
      playerCue: input.playerCue ?? null, focusNote: input.focusNote ?? null,
    });
  const response = storySchema.parse(await askGemini(prompt, video, WATCH_FPS.see));
  if (!response.isFootball || !response.moments.length) throw new Error("NOT_FOOTBALL");
  let { timeline, unsureGoalTimes } = buildTimeline({
    response, durationSeconds: input.durationSeconds, focusMode: input.focusMode,
    playerName: input.playerName, teamName: input.teamName,
  });
  // One focused second look at a goal Gemini wasn't sure about.
  for (const at of unsureGoalTimes) {
    let verdict = null;
    try {
      verdict = goalCheckSchema.parse(await askGemini(goalCheckPrompt(at), video, WATCH_FPS.goalCheck, "goal second look"));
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

function sheetFor(input: Subject & { personality: CommentaryPersonality; language: CommentaryLanguage;
  voiceId: string; durationSeconds: number }): TeamSheetInput {
  return {
    focusMode: input.focusMode, playerName: input.playerName, teamName: input.teamName,
    playerRole: input.playerRole ?? null, playerCue: input.playerCue ?? null, focusNote: input.focusNote ?? null,
    personality: input.personality, language: input.language, voiceId: input.voiceId, durationSeconds: input.durationSeconds,
  };
}

type Author = "gemini" | "claude";
const AUTHOR_TAG = /;\s*by=(gemini|claude)/;
const authorOf = (segments: CommentarySegment[]): Author | null =>
  (segments.find(s => AUTHOR_TAG.test(s.delivery))?.delivery.match(AUTHOR_TAG)?.[1] as Author | undefined) ?? null;

/**
 * Two of the greatest commentators call the clip: Gemini with the video in
 * front of it, Claude from Gemini's full telling. Each call passes the same
 * checks (one rewrite allowed). One passes: it wins. Both pass: Gemini, who
 * saw the play, judges them blind, twice with the order swapped, truth first.
 * WRITER_CRAFT_GUIDANCE=off, or no video: Claude alone with the launch brief.
 */
export async function writeCommentary(input: Subject & {
  events: SportEvent[]; durationSeconds: number; personality: CommentaryPersonality;
  language: CommentaryLanguage; voiceId: string; onReport?: Report;
  videoPath?: string; workDir?: string;
}): Promise<CommentarySegment[]> {
  const timeline = loadTimeline(input.events, input);
  const base = { timeline, durationSeconds: input.durationSeconds, personality: input.personality,
    language: input.language, voiceId: input.voiceId, onReport: input.onReport };
  if (!craftGuidanceEnabled() || !input.videoPath || !input.workDir) {
    const script = await writeCheckedScript({ ...base, write: askClaude });
    return toSegments(script, timeline, input, null);
  }
  const sheet = sheetFor(input);
  const video = await watchableCopy(input.videoPath, input.workDir);
  const writers: Record<Author, { label: Author; write: (prompt: string) => Promise<unknown>; brief: string }> = {
    gemini: { label: "gemini", write: prompt => askGemini(prompt, video, WATCH_FPS.see, "write"),
      brief: callBrief({ ...sheet, timeline, author: "watcher" }) },
    claude: { label: "claude", write: askClaude,
      brief: callBrief({ ...sheet, timeline, author: "partner", telling: timeline.telling }) },
  };
  const [gemini, claude] = await Promise.allSettled([
    writeCheckedScript({ ...base, ...writers.gemini }),
    writeCheckedScript({ ...base, ...writers.claude }),
  ]);
  if (gemini.status === "rejected" && claude.status === "rejected") throw gemini.reason;
  const calls: Partial<Record<Author, Script>> = {
    ...(gemini.status === "fulfilled" ? { gemini: gemini.value } : {}),
    ...(claude.status === "fulfilled" ? { claude: claude.value } : {}),
  };
  const winner: Author = !calls.gemini ? "claude" : !calls.claude ? "gemini"
    : await judgeCalls(video, sheet, calls.gemini, calls.claude, input.onReport);
  input.onReport?.({ stage: "commentators", winner, passed: { gemini: Boolean(calls.gemini), claude: Boolean(calls.claude) },
    calls: Object.fromEntries(Object.entries(calls).map(([who, call]) => [who, asCall(call!)])) });

  const script = calls[winner]!;
  return toSegments(script, timeline, input, winner);
}

function toSegments(script: Script, timeline: SharedTimeline, input: { durationSeconds: number; language: CommentaryLanguage },
  author: Author | null): CommentarySegment[] {
  const segments = scriptToSegments(script, timeline, input.durationSeconds, input.language)
    .map(segment => author ? { ...segment, delivery: `${segment.delivery}; by=${author}` } : segment);
  if (!segments.length) throw new Error("NO_COMMENTARY_SEGMENTS");
  return segments;
}

const judgeSchema = z.object({
  winner: z.enum(["A", "B"]),
  faultsA: z.array(z.string()).default([]),
  faultsB: z.array(z.string()).default([]),
  why: z.string().default(""),
});
const asCall = (script: Script) => [...script.lines].sort((a, b) => a.startSeconds - b.startSeconds)
  .map(line => `${line.startSeconds.toFixed(1)}s  ${line.text}`).join("\n");

/** Gemini judges blind, twice with A and B swapped; a split goes to the call with fewer faults. */
async function judgeCalls(video: Buffer, sheet: TeamSheetInput, gemini: Script, claude: Script, onReport?: Report): Promise<Author> {
  const verdicts: Array<{ order: string; winner: Author; faults: Record<Author, number>; why: string }> = [];
  for (const [a, b, order] of [["gemini", "claude", "gemini=A"], ["claude", "gemini", "claude=A"]] as const) {
    try {
      const calls: Record<Author, Script> = { gemini, claude };
      const verdict = judgeSchema.parse(await askGemini(judgeBrief({ ...sheet, a: asCall(calls[a]), b: asCall(calls[b]) }),
        video, WATCH_FPS.finalCheck, "judge"));
      verdicts.push({ order, winner: verdict.winner === "A" ? a : b, why: verdict.why,
        faults: { [a]: verdict.faultsA.length, [b]: verdict.faultsB.length } as Record<Author, number> });
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Judge unavailable");
    }
  }
  const votes = { gemini: verdicts.filter(v => v.winner === "gemini").length, claude: verdicts.filter(v => v.winner === "claude").length };
  const faults = { gemini: verdicts.reduce((n, v) => n + v.faults.gemini, 0), claude: verdicts.reduce((n, v) => n + v.faults.claude, 0) };
  // A commentary with factual errors never beats one without. Otherwise agreement
  // wins; a split (or no verdict) goes to fewer faults, then to the one who saw the play.
  const clean: Author | null = faults.gemini === 0 && faults.claude > 0 ? "gemini"
    : faults.claude === 0 && faults.gemini > 0 ? "claude" : null;
  const winner: Author = clean ?? (votes.gemini !== votes.claude ? (votes.gemini > votes.claude ? "gemini" : "claude")
    : faults.claude < faults.gemini ? "claude" : "gemini");
  onReport?.({ stage: "judge", verdicts, votes, faults, winner });
  return winner;
}

// ------------------------------------------------------------------ VOICE

const CROWD_TAG = /;\s*crowd=(swell|ooh|roar|applause)@(-?\d+(?:\.\d+)?)/g;
const MUST_TAG = /;\s*must=[^;]*/g;
const isRequired = (segment: CommentarySegment) => mustCall(segment) !== null;

/** Strip internal tags before the voice sees the delivery note. */
export function voiceDelivery(delivery: string): string {
  return delivery.replace(CROWD_TAG, "").replace(MUST_TAG, "").replace(/;\s*by=(gemini|claude)/g, "").trim();
}

export type VoicedTrack = OneTakeTrack;

/** Every essential call heard on its moment: the goal WORD within its window, other calls on their moment. */
export function essentialProblems(segments: CommentarySegment[], tracks: VoicedTrack[], names: string[] = []): string[] {
  const problems: string[] = [];
  // Supplied names must survive placement, not just appear in the script.
  for (const name of names) {
    if (!tracks.some(t => mentionsName(t.segment.spokenText, name))) {
      problems.push(`The name ${JSON.stringify(name)} is not in any line that fits; bring it into a line that does (the build-up, the moment or the goal call).`);
    }
  }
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
/** The last placement pass never fails a clip: it may speed a line up a little more. */
const RELAXED_MAX_TEMPO = 1.25;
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
export function placeLines(measured: MeasuredLine[], clipDuration: number, relaxed = false):
  Array<{ index: number; startSeconds: number; tempo: number }> {
  const end = clipDuration - 0.05;
  const maxTempo = relaxed ? RELAXED_MAX_TEMPO : MAX_TEMPO;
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
      if (!relaxed && (tempo > MAX_TEMPO || start < cursor - 0.01 || start < 0)) throw new Error("PREMIUM_REQUIRED_CALL_DOES_NOT_FIT");
      // Relaxed (the last pass, never a failure): a touch faster, and the call
      // may start a moment late rather than cut what came before or the clip.
      tempo = Math.min(tempo, maxTempo);
      start = Math.max(anchorStart(m, tempo), relaxed ? cursor : 0, 0);
      placed.push({ index, startSeconds: Math.max(0, start), tempo: Math.round(tempo * 1000) / 1000 });
      cursor = start + m.duration / tempo + GAP;
      continue;
    }
    const start = Math.max(m.segment.startSeconds - m.speechOffset, cursor);
    // Strict pass: a line that would start well late or not fit is left out and
    // REPORTED, so the commentator can refit it. Relaxed (last) pass: it is
    // placed late or a touch faster rather than lost; only a line with no
    // room at all before the clip ends is left out.
    if (!relaxed && start + m.speechOffset - m.segment.startSeconds > 1.25) continue;
    const room = limit - start;
    if (room <= 0.3) continue;
    if (!relaxed && m.duration / room > maxTempo) continue;
    const tempo = Math.min(maxTempo, Math.max(1, m.duration / room));
    placed.push({ index, startSeconds: start, tempo: Math.round(tempo * 1000) / 1000 });
    cursor = start + m.duration / tempo + GAP;
  }
  return placed;
}

/** The goal cry the writer marked on its goal line. */
function markedGoalWord(segment: CommentarySegment): string | undefined {
  return segment.delivery.match(/;\s*goalword=([^;]+)/)?.[1].trim() || undefined;
}

/**
 * When the provider's text differs slightly from ours (punctuation, Arabic
 * marks, number forms), estimate where speech and the goal word fall from
 * their position in the line instead of losing the take.
 */
function estimateTiming(alignment: Alignment, phrase: string, goalWord?: string):
  { speechStart: number; speechEnd: number; goalWordOffset?: number } | undefined {
  const starts = alignment.character_start_times_seconds;
  const ends = alignment.character_end_times_seconds;
  const spoken = alignment.characters.map((c, i) => ({ c, i })).filter(({ c }) => c.trim() && !/^\[|\]$/.test(c));
  if (!spoken.length) return undefined;
  const speechStart = starts[spoken[0].i];
  const speechEnd = ends[spoken[spoken.length - 1].i];
  if (!(speechEnd > speechStart)) return undefined;
  if (!goalWord) return { speechStart, speechEnd };
  const at = phrase.toLocaleLowerCase().indexOf(goalWord.toLocaleLowerCase());
  const share = at >= 0 ? at / Math.max(1, phrase.length) : 0;
  return { speechStart, speechEnd, goalWordOffset: share * (speechEnd - speechStart) };
}

export type Synthesize = (input: {
  voiceId: string; text: string; personality: CommentaryPersonality; language: CommentaryLanguage;
}) => Promise<{ audio: Buffer; alignment: Alignment }>;

/** Line by line with word timings: the third and last generation. */
/** Takes of the goal-call line to choose from (GOAL_LINE_TAKES=1 voices it once, as launched). */
export function goalLineTakes(env = process.env): number {
  return env.GOAL_LINE_TAKES?.trim() === "1" ? 1 : 2;
}

type GoalTake = { path: string; duration: number; maxVolumeDb: number; speechOffset: number; goalWordOffset?: number };
/**
 * The better of two takes of the goal call, by documented checks in order:
 *   1. audible, and the goal word is found in it (else the take is out);
 *   2. fits its slot at normal speed (goal word on the goal, done before the next line);
 *   3. the goal word comes sooner (the call lands tighter on the moment);
 *   4. more energy (higher peak level).
 */
export function chooseGoalTake(takes: GoalTake[], goalAt: number, nextStart: number): { index: number; reasons: string[] } {
  const scored = takes.map((take, index) => {
    const valid = take.maxVolumeDb > SILENT_DB && take.goalWordOffset !== undefined;
    const fits = valid && goalAt - take.goalWordOffset! + take.duration <= nextStart + 1e-6;
    return { index, valid, fits, wordOffset: take.goalWordOffset ?? Infinity, peak: take.maxVolumeDb };
  });
  const ranked = [...scored].sort((x, y) =>
    Number(y.valid) - Number(x.valid) || Number(y.fits) - Number(x.fits) ||
    (Math.abs(x.wordOffset - y.wordOffset) > 0.05 ? x.wordOffset - y.wordOffset : 0) || y.peak - x.peak);
  const best = ranked[0];
  const reasons = scored.map(t => `take ${t.index + 1}: ${t.valid ? "goal word heard" : "rejected (silent or no goal word)"}` +
    (t.valid ? `, ${t.fits ? "fits" : "would need speeding up"}, goal word at +${t.wordOffset.toFixed(2)}s, peak ${t.peak.toFixed(1)} dB` : ""));
  return { index: best.index, reasons };
}

async function voiceLineByLine({
  segments, clipDuration, workDir, voiceId, personality, language, synthesize, probeDuration, changeTempo,
  measureLoudness, generation, onSilent, onMeasured, onReport, relaxed = false,
}: {
  segments: CommentarySegment[]; clipDuration: number; workDir: string; voiceId: string;
  personality: CommentaryPersonality; language: CommentaryLanguage; synthesize: Synthesize;
  probeDuration: (filePath: string) => Promise<number>;
  changeTempo: (input: string, output: string, factor: number) => Promise<void>;
  measureLoudness: (filePath: string) => Promise<number>;
  generation: number;
  onSilent: (line: string, maxVolumeDb: number) => void;
  /** Every recorded line's real duration, reported even if placement then fails. */
  onMeasured: (lines: Array<{ segment: CommentarySegment; seconds: number }>) => void;
  onReport?: Report;
  relaxed?: boolean;
}): Promise<VoicedTrack[]> {
  const { goalCallStyle } = getCommentaryVoicePerformance(voiceId);
  const measured: Array<MeasuredLine & { maxVolumeDb: number }> = [];
  for (const [index, segment] of segments.entries()) {
    const { text, phrases } = buildOneTakeScript([segment], personality, goalCallStyle);
    const call = mustCall(segment);
    const goalWord = call?.kind === "goal" ? (markedGoalWord(segment) ?? goalCry(phrases[0], language)) : undefined;
    // The goal call is where takes differ most: voice it twice and keep the better one.
    const takeCount = call?.kind === "goal" ? goalLineTakes() : 1;
    const takes: GoalTake[] = [];
    for (let take = 0; take < takeCount; take++) {
      const { audio, alignment } = await synthesize({ voiceId, text, personality, language });
      const filePath = path.join(workDir, `premium-g${generation}-line-${index}${take ? `-take${take + 1}` : ""}.mp3`);
      await writeFile(filePath, audio);
      const timing = locatePhrases(alignment, phrases, [goalWord])?.[0] ?? estimateTiming(alignment, phrases[0], goalWord);
      takes.push({ path: filePath, duration: await probeDuration(filePath), maxVolumeDb: await measureLoudness(filePath),
        speechOffset: timing?.speechStart ?? 0,
        ...(timing?.goalWordOffset !== undefined ? { goalWordOffset: timing.speechStart + timing.goalWordOffset } : {}) });
    }
    let chosen = takes[0];
    if (takes.length > 1 && call) {
      const nextStart = segments[index + 1]?.startSeconds ?? clipDuration;
      const choice = chooseGoalTake(takes, call.at, Math.min(nextStart, clipDuration));
      chosen = takes[choice.index];
      onReport?.({ stage: "goal-line-takes", generation, takes: takes.length, chosenTake: choice.index + 1, reasons: choice.reasons });
    }
    // Silence guard: a recording that is not audible is never placed as speech.
    if (!(chosen.maxVolumeDb > SILENT_DB)) {
      onSilent(segment.spokenText, chosen.maxVolumeDb);
      continue;
    }
    measured.push({ segment, path: chosen.path, duration: chosen.duration, maxVolumeDb: chosen.maxVolumeDb,
      speechOffset: chosen.speechOffset,
      ...(chosen.goalWordOffset !== undefined ? { goalWordOffset: chosen.goalWordOffset } : {}) });
  }
  onMeasured(measured.map(m => ({ segment: m.segment, seconds: m.duration })));
  const tracks: VoicedTrack[] = [];
  for (const { index, startSeconds, tempo } of placeLines(measured, clipDuration, relaxed)) {
    const m = measured[index];
    let trackPath = m.path;
    let maxVolumeDb = m.maxVolumeDb;
    if (tempo > 1.001) {
      trackPath = path.join(workDir, `premium-g${generation}-line-${index}-fit.mp3`);
      await changeTempo(m.path, trackPath, tempo);
      maxVolumeDb = await measureLoudness(trackPath);
      if (!(maxVolumeDb > SILENT_DB)) { onSilent(m.segment.spokenText, maxVolumeDb); continue; }
    }
    tracks.push({
      path: trackPath, startSeconds, maxVolumeDb, tempo,
      speechAt: startSeconds + m.speechOffset / tempo,
      ...(m.goalWordOffset !== undefined ? { goalWordAt: startSeconds + m.goalWordOffset / tempo } : {}),
      segment: { ...m.segment, startSeconds, targetDurationSeconds: await probeDuration(trackPath) },
    });
  }
  return tracks;
}

/**
 * Customer path (locked): line by line, the path that produced the approved
 * reference clips.
 *   1. every line voiced on its own; essential calls locked to their moments;
 *   2. if an essential call misses (or a line is silent), Claude rewrites once
 *      using the measured timings and this voice's pace, and it is voiced again;
 *   3. still missing → the clip is not delivered (free retry).
 * voicePath "one-take" is the comparison path only (pilot), never customers.
 */
export async function performCommentary(input: Subject & {
  segments: CommentarySegment[]; events: SportEvent[]; clipDuration: number; workDir: string;
  voiceId: string; personality: CommentaryPersonality; language: CommentaryLanguage;
  synthesize: Synthesize;
  voicePath?: "line-by-line" | "one-take";
  oneTake?: (segments: CommentarySegment[], onPlan: Report) => Promise<VoicedTrack[] | null>;
  rewrite?: (previous: CommentarySegment[], notes: string[]) => Promise<CommentarySegment[]>;
  onNewScript?: (segments: CommentarySegment[]) => Promise<void>;
  probeDuration: (filePath: string) => Promise<number>;
  changeTempo: (input: string, output: string, factor: number) => Promise<void>;
  measureLoudness: (filePath: string) => Promise<number>;
  onReport?: Report;
  /** Rewrites with the measured timings before the last pass (the launch path: 1). */
  fitRewrites?: number;
  /** End with a relaxed placement pass instead of failing the clip over timing. */
  relaxedFinal?: boolean;
  /** Fail the clip if a supplied name doesn't survive placement (the launch path). */
  requireNames?: boolean;
}): Promise<{ tracks: VoicedTrack[]; segments: CommentarySegment[] }> {
  let segments = input.segments;
  const pace = voicePace(input.voiceId, input.language);
  const names = input.requireNames === false ? [] : suppliedNames(input.playerName, input.teamName);
  const voice = async (generation: number, relaxed = false) => {
    const silent: Array<{ line: string; maxVolumeDb: number }> = [];
    let measured: Array<{ segment: CommentarySegment; seconds: number }> = [];
    let tracks: VoicedTrack[] | null;
    let method: string = "line-by-line";
    const details: Record<string, unknown> = {};
    if (input.voicePath === "one-take" && input.oneTake) {
      method = "one-take";
      tracks = await input.oneTake(segments, d => Object.assign(details, d));
    } else {
      tracks = await voiceLineByLine({ ...input, segments, generation, relaxed,
        onSilent: (line, maxVolumeDb) => silent.push({ line, maxVolumeDb }),
        onMeasured: lines => { measured = lines; } })
        .catch((error: unknown) => {
          if (error instanceof Error && error.message === "PREMIUM_REQUIRED_CALL_DOES_NOT_FIT") return null;
          throw error;
        });
    }
    const problems = tracks ? essentialProblems(segments, tracks, names)
      : [`The essential calls could not be placed on their moments (${String(details.reason ?? "did not fit")}).`];
    const omitted = segments.filter(s => !(tracks ?? []).some(t => t.segment.delivery === s.delivery &&
      t.segment.spokenText === s.spokenText)).map(s => s.spokenText);
    input.onReport?.({ stage: "voice", generation, method, voicePaceWordsPerSecond: pace,
      planned: segments.length, audible: tracks?.length ?? 0, omitted, silent, problems,
      placedAudioTiming: placedAudioTimingEvidence(segments, tracks),
      ...(method === "one-take" ? { oneTake: details } : {}) });
    if (!measured.length && tracks) measured = tracks.map(t => ({ segment: t.segment, seconds: t.segment.targetDurationSeconds }));
    return { tracks, problems, omitted, measured };
  };
  const fitNotes = (last: { problems: string[]; omitted: string[]; tracks: VoicedTrack[] | null;
    measured: Array<{ segment: CommentarySegment; seconds: number }> }) => [
    ...last.problems,
    ...last.omitted.map(line => `"${line}" was recorded but there was no room left for it, so it was not used.`),
    ...(last.tracks ?? []).flatMap(t => {
      const planned = segments.find(s => s.delivery === t.segment.delivery && s.spokenText === t.segment.spokenText);
      const late = planned ? (t.speechAt ?? t.startSeconds) - planned.startSeconds : 0;
      const notes: string[] = [];
      if (late > 0.5) notes.push(`"${t.segment.spokenText}" could only start ${late.toFixed(1)}s later than you placed it, because the line before ran into its time.`);
      if ((t.tempo ?? 1) > 1.03) notes.push(`"${t.segment.spokenText}" had to be sped up by ${Math.round(((t.tempo ?? 1) - 1) * 100)}% to fit.`);
      return notes;
    }),
    `This voice speaks at about ${pace} words per second (an estimate from its own recordings; the measured times below are what really happened).`,
    ...last.measured.map(({ segment, seconds }) => {
      const index = segments.findIndex(s => s.delivery === segment.delivery && s.spokenText === segment.spokenText);
      const nextStart = segments[index + 1]?.startSeconds ?? input.clipDuration;
      const call = mustCall(segment);
      const from = call?.kind === "goal" ? call.at : segment.startSeconds;
      const available = Math.max(0, Math.min(nextStart, input.clipDuration - 0.05) - from);
      return `Measured: "${segment.spokenText}" took ${seconds.toFixed(2)}s when spoken; it has ${available.toFixed(2)}s available${index + 1 >= segments.length ? " before the clip ends" : " before the next line"}.`;
    }),
  ];

  // Done means every line was heard on its moment: nothing dropped, nothing
  // late, nothing the commentator doesn't know about.
  const done = (r: { tracks: VoicedTrack[] | null; problems: string[]; omitted: string[] }) =>
    Boolean(r.tracks?.length) && !r.problems.length && (!input.relaxedFinal || !r.omitted.length);
  let last = await voice(1);
  if (done(last)) return { tracks: last.tracks!, segments };
  let generation = 1;
  for (let attempt = 0; input.rewrite && attempt < (input.fitRewrites ?? 1); attempt++) {
    try {
      segments = await input.rewrite(segments, fitNotes(last));
      await input.onNewScript?.(segments);
      last = await voice(++generation);
      if (done(last)) return { tracks: last.tracks!, segments };
    } catch (error) {
      input.onReport?.({ stage: "voice", generation: generation + 1, outcome: "rewrite_failed",
        errorName: error instanceof Error ? error.message : "UnknownError" });
      break;
    }
  }
  if (input.relaxedFinal) {
    // The last pass never fails the clip over timing: relaxed placement of the latest script.
    const final = await voice(++generation, true);
    if (final.tracks?.length) return { tracks: final.tracks, segments };
  }
  throw new Error("PREMIUM_REQUIRED_CALL_DOES_NOT_FIT");
}

/** Rewrite hook for the voice stage: same writer, same timeline, measured timing as the reason. */
export async function rewriteForTiming(input: Subject & {
  previous: CommentarySegment[]; notes: string[]; events: SportEvent[]; durationSeconds: number;
  personality: CommentaryPersonality; language: CommentaryLanguage; voiceId: string; onReport?: Report;
  videoPath?: string; workDir?: string;
}): Promise<CommentarySegment[]> {
  const timeline = loadTimeline(input.events, input);
  // The commentator who wrote the call rewrites it with the measured timings
  // (Gemini with the video in front of it, so nothing gets invented).
  const author = craftGuidanceEnabled() ? authorOf(input.previous) : null;
  const video = author === "gemini" && input.videoPath && input.workDir ? await watchableCopy(input.videoPath, input.workDir) : null;
  const sheet = sheetFor(input);
  const script = await writeCheckedScript({
    timeline, durationSeconds: input.durationSeconds, personality: input.personality, language: input.language,
    voiceId: input.voiceId, onReport: input.onReport,
    ...(video
      ? { label: "gemini", write: (prompt: string) => askGemini(prompt, video, WATCH_FPS.see, "rewrite"), brief: callBrief({ ...sheet, timeline, author: "watcher" }) }
      : author
        ? { label: "claude", write: askClaude, brief: callBrief({ ...sheet, timeline, author: "partner", telling: timeline.telling }) }
        : { write: askClaude }),
    revision: { previous: input.previous.map(s => ({ startSeconds: s.startSeconds, text: s.spokenText })), notes: input.notes },
  });
  return toSegments(script, timeline, input, video ? "gemini" : author);
}

// ------------------------------------------------------------------ CROWD

export type CrowdCue = {
  kind: CrowdKind | "cheer"; startSeconds: number; gain: number; durationSeconds: number;
  /** Level the sound is evened out to before its gain (mixer default -18 LUFS). */
  loudnessLufs?: number;
};

const crowdShape: Record<CrowdKind, { gain: number; seconds: number }> = {
  swell: { gain: 0.45, seconds: 3 },
  ooh: { gain: 0.6, seconds: 2 },
  roar: { gain: 0.95, seconds: 6 },
  applause: { gain: 0.6, seconds: 3.5 },
};

type CueTrack = { startSeconds: number; segment: CommentarySegment; goalWordAt?: number; durationSeconds?: number };

/** The writer's roar on a moment that isn't a goal: a short cheer, never the sustained goal roar. */
const WRITER_ROAR_CHEER = { gain: 0.75, seconds: 2.5 };

function writerCues(tracks: CueTrack[], roarsAllowed = false): Array<{ kind: CrowdKind; start: number }> {
  const writer: Array<{ kind: CrowdKind; start: number }> = [];
  for (const track of tracks) {
    for (const match of track.segment.delivery.matchAll(CROWD_TAG)) {
      const kind = match[1] as CrowdKind;
      if (kind === "roar" && !roarsAllowed) continue; // goal roars come from the timeline only
      writer.push({ kind, start: Math.max(0, track.startSeconds + Number(match[2])) });
    }
  }
  return writer.sort((a, b) => a.start - b.start);
}

const distinctGoals = (goalTimes: number[]) =>
  [...goalTimes].sort((a, b) => a - b).filter((t, i, all) => i === 0 || t - all[i - 1] >= 2);

/**
 * The crowd as launched (kept for side-by-side comparison): roars at every
 * confirmed goal plus the writer's cues where they don't clash.
 */
export function launchCrowdCues(tracks: CueTrack[], clipDuration: number, goalTimes: number[] = []): CrowdCue[] {
  const roars = distinctGoals(goalTimes).map(start => ({ kind: "roar" as CrowdKind, start }));
  const others = writerCues(tracks)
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

/** A goal roar lasts this long at most (the sustained roar files are 8–10 s). */
const GOAL_ROAR_SECONDS = 9;
/** Goal roar level before ducking: in the pause after the call it stands just above the commentary. */
const GOAL_ROAR_LUFS = -15;

/**
 * The stadium follows the football:
 * - at every confirmed goal, one sustained roar from the instant it goes in:
 *   under the goal call it makes way for the voice, in the pause after it the
 *   stadium erupts, and it makes way again for the payoff;
 * - a short cheer on confirmed non-goal key moments (from the analysis
 *   timestamps, never inferred from the script's words);
 * - the writer's swells, oohs and applause where they don't clash, and the
 *   writer's roar on a non-goal moment as a short cheer.
 */
export function crowdCuesFromTracks(
  tracks: CueTrack[],
  clipDuration: number,
  goalTimes: number[] = [],
  keyMomentTimes: number[] = [],
): CrowdCue[] {
  const goals = distinctGoals(goalTimes);
  const cues: CrowdCue[] = [];
  const busy: Array<[number, number]> = []; // where goal crowd already sits
  for (const goal of goals) {
    // One sustained roar per goal, from the instant it goes in. It makes way
    // for the goal call (ducked by the voice) and swells back up in the pause
    // after it, then makes way again for the payoff: one roar, never restarted.
    const length = Math.min(GOAL_ROAR_SECONDS, clipDuration - goal);
    cues.push({ kind: "roar", startSeconds: goal, gain: 1, loudnessLufs: GOAL_ROAR_LUFS, durationSeconds: length });
    busy.push([goal - 0.5, goal + Math.max(4, length)]);
  }
  const clashes = (t: number) => busy.some(([a, b]) => t > a && t < b);
  // The shot that goes in gets the goal roar, not a cheer just before it.
  const cheers = [...keyMomentTimes].sort((a, b) => a - b)
    .filter(t => !clashes(t) && !goals.some(g => g >= t && g - t < 2) && t < clipDuration - 0.5)
    .filter((t, i, all) => i === 0 || t - all[i - 1] >= 3);
  for (const t of cheers) {
    cues.push({ kind: "cheer", startSeconds: t, gain: 0.75, durationSeconds: Math.min(2.5, clipDuration - t) });
  }
  const others = writerCues(tracks, true)
    .filter(c => !clashes(c.start))
    .filter(c => !cheers.some(t => Math.abs(c.start - t) < 1.2))
    .filter(c => !(c.kind === "swell" && goals.some(g => g > c.start && g - c.start < 1)))
    .filter((c, i, all) => i === 0 || !(all[i - 1].kind === c.kind && c.start - all[i - 1].start < 1.5));
  for (const c of others) {
    if (c.kind === "roar") {
      // The writer asked the stadium to erupt on a save, a tackle, a piece of skill: a short cheer.
      cues.push({ kind: "cheer", startSeconds: c.start, gain: WRITER_ROAR_CHEER.gain,
        durationSeconds: Math.max(0.5, Math.min(WRITER_ROAR_CHEER.seconds, clipDuration - c.start)) });
      continue;
    }
    const shape = crowdShape[c.kind];
    const nextGoal = goals.find(g => g > c.start) ?? Infinity;
    const seconds = c.kind === "swell" ? Math.min(shape.seconds, nextGoal - c.start + 0.3) : shape.seconds;
    cues.push({ kind: c.kind, startSeconds: c.start, gain: shape.gain,
      durationSeconds: Math.max(0.5, Math.min(seconds, clipDuration - c.start)) });
  }
  return cues.filter(c => c.startSeconds < clipDuration - 0.3)
    .sort((a, b) => a.startSeconds - b.startSeconds)
    .slice(0, 10);
}

/**
 * Confirmed non-goal key moments worth a cheer, from the analysis timestamps:
 * the clip's climax/star moment and any top-importance moment the analysis was
 * sure about. Only moments a crowd cheers (saves, tackles, blocks, skill, the
 * killer pass); shots and near misses keep the writer's "ooh", goals their roar.
 */
export function keyMomentTimesFromEvents(events: SportEvent[], subject: {
  focusMode: CommentaryFocusMode; playerName: string | null; teamName: string | null;
}): number[] {
  const timeline = timelineFromEvents(events, subject);
  if (!timeline) return [];
  return timeline.moments
    .filter(m => CHEER_KINDS.has(m.kind) && m.confidence >= KEY_MOMENT_CONFIDENCE)
    .filter(m => m.id === timeline.starMomentId || m.importance >= 3)
    .map(m => m.atSeconds);
}
const KEY_MOMENT_CONFIDENCE = 0.6;
const CHEER_KINDS = new Set<string>(["save", "tackle", "interception", "block", "skill", "dribble", "through_ball", "assist"]);

// ------------------------------------------------------------ FINAL CHECK

/**
 * Gemini watches and listens to the exact file the customer will receive and
 * compares what is heard with the essential moments. Null = the check itself
 * was unavailable (logged; a provider outage does not fail a paid clip).
 */
export async function listenToFinishedClip(
  videoPath: string, workDir: string, segments: CommentarySegment[], names: string[] = [],
): Promise<{ pass: boolean; problems: string[]; transcript: string; namesHeard: Array<{ name: string; heard: boolean }> } | null> {
  try {
    const calls = mustCallsFrom(segments);
    const result = listenSchema.parse(await askGemini(listenPrompt(calls, names), await reviewCopy(videoPath, workDir), WATCH_FPS.finalCheck, "final check"));
    return { ...listenVerdict(result, calls, names), transcript: result.transcript,
      namesHeard: names.map(name => ({ name, heard: Boolean(result.namesHeard.find(n =>
        n.name.trim().toLowerCase() === name.trim().toLowerCase())?.heard) })) };
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Final check unavailable");
    return null;
  }
}
