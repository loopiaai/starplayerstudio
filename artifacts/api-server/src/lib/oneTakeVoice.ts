/**
 * EXPERIMENT (off by default): synthesize the whole script as ONE continuous
 * ElevenLabs take, so energy builds through the move instead of resetting on
 * every line. Character timestamps locate each phrase; the take is cut in the
 * natural pauses between phrases and each piece is placed at its action time.
 *
 * Same script, voice, tags and crowd mix as the per-line path, so a listening
 * comparison isolates one variable: how the voice is recorded.
 *
 * Premium commentary uses it by default (COMMENTARY_VOICE_MODE=per-line to
 * turn it off). Any failure returns null and the caller voices line by line.
 */
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CommentaryPersonality, CommentarySegment, SportEvent } from "@workspace/db";
import { performanceTags } from "./broadcastAudio";
import { mentionsName } from "./commentaryPersonalisation";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { END_PADDING_SECONDS, MAX_TEMPO_FACTOR } from "./voiceTiming";
import { getCommentaryVoicePerformance, type GoalCallStyle } from "./voiceCatalogue";
import { goalCry } from "./goalPerformance";

const execFileAsync = promisify(execFile);

export const ONE_TAKE_MODE = "one-take";
export function oneTakeVoiceEnabled(): boolean {
  return process.env.COMMENTARY_VOICE_MODE !== "per-line";
}

/** Most silence kept before a phrase's first word inside its piece. */
const LEAD_IN_SECONDS = 0.12;
/** Most silence kept after a phrase's last word inside its piece. */
const TAIL_SECONDS = 0.15;
/** A non-goal call may trail its action by at most this much (matches per-line rule). */
const MAX_LATENESS_SECONDS = 1.25;
/** Uniform speed-ups tried in order; one factor for the whole take keeps it consistent. */
const TEMPO_LADDER = [1, 1.04, 1.08, 1.12, MAX_TEMPO_FACTOR];
/** Eleven v3 per-request text limit is 5,000 characters; stay well inside it. */
const MAX_TAKE_CHARACTERS = 4500;

/** Lines locked to their moment: verified goal calls (legacy) and premium must-call lines. */
const isGoal = (segment: CommentarySegment) =>
  segment.delivery.startsWith("CONFIRMED_GOAL_CALL") || /;\s*must=/.test(segment.delivery);
const cleanText = (text: string) => text.replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();

export type PhraseTiming = {
  speechStart: number;
  speechEnd: number;
  /** Seconds from the phrase's first word to its goal word, measured in the take. */
  goalWordOffset?: number;
};

/** Premium must-call tag: "; must=<id>:<kind>@<seconds>". */
export function mustCall(segment: CommentarySegment): { id: string; kind: string; at: number } | null {
  const match = segment.delivery.match(/;\s*must=([\w-]+):([\w-]+)@(-?\d+(?:\.\d+)?)/);
  return match ? { id: match[1], kind: match[2], at: Number(match[3]) } : null;
}
/** The goal word lands just after the ball crosses the line, never before. */
export const GOAL_WORD_LEAD = 0.1;
export const GOAL_WORD_WINDOW = 0.5;
/** Peak level at or below which a piece counts as silent (speech peaks around -20 to -1 dB). */
export const SILENT_DB = -45;
export type Alignment = {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
};
export type PlannedPiece = {
  index: number;
  cutStart: number;
  cutEnd: number;
  /** Clip time at which the piece (including its short lead-in) starts. */
  placeAt: number;
  /** Clip time at which the piece ends, after tempo. */
  end: number;
};
export type OneTakePlan = { tempo: number; pieces: PlannedPiece[]; dropped: number[] };

/** The take's text: each phrase keeps its own performance tags, in script order. */
export function buildOneTakeScript(
  segments: CommentarySegment[],
  personality: CommentaryPersonality,
  goalCallStyle: GoalCallStyle,
): { text: string; phrases: string[] } {
  const phrases = segments.map(segment => cleanText(segment.spokenText));
  const text = segments.map((segment, index) =>
    [...performanceTags({ personality, delivery: segment.delivery.replace(/;\s*(must|crowd|goalword|by)=[^;]*/g, ""), goalCallStyle }),
      phrases[index]].join(" "))
    .join(" ");
  return { text, phrases };
}

/**
 * Find each phrase, in order, in the provider's character alignment. Returns
 * null if any phrase cannot be located: never guess where a word was spoken.
 */
export function locatePhrases(
  alignment: Alignment, phrases: string[], goalWords: Array<string | undefined> = [],
): PhraseTiming[] | null {
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment;
  if (characters.length !== starts.length || characters.length !== ends.length) return null;
  // Map every position of the joined string back to its alignment entry.
  let joined = "";
  const owner: number[] = [];
  characters.forEach((chars, entry) => {
    joined += chars;
    for (let k = 0; k < chars.length; k++) owner.push(entry);
  });
  const haystack = joined.toLocaleLowerCase();
  const timings: PhraseTiming[] = [];
  let cursor = 0;
  for (const phrase of phrases) {
    const needle = phrase.toLocaleLowerCase();
    if (!needle) return null;
    const at = haystack.indexOf(needle, cursor);
    if (at < 0) return null;
    let last = at + needle.length - 1;
    while (last > at && /\s/.test(joined[last])) last--;
    const speechStart = starts[owner[at]];
    const speechEnd = ends[owner[last]];
    if (!(speechEnd > speechStart)) return null;
    const goalWord = goalWords[timings.length]?.toLocaleLowerCase();
    const goalAt = goalWord ? needle.indexOf(goalWord) : -1;
    timings.push({ speechStart, speechEnd,
      ...(goalAt >= 0 ? { goalWordOffset: starts[owner[at + goalAt]] - speechStart } : {}) });
    cursor = at + needle.length;
  }
  return timings;
}

/**
 * Decide where each piece of the take goes. Pure and deterministic.
 * Rules shared with the per-line path: no call before its action, goal calls
 * start exactly at the goal, nothing runs past the clip end, every supplied
 * name is still spoken. Optional phrases may be dropped; essential ones never.
 */
export function planOneTakePieces({
  timings, segments, takeDuration, clipDuration, requiredNames, events = [],
}: {
  timings: PhraseTiming[];
  segments: CommentarySegment[];
  takeDuration: number;
  clipDuration: number;
  requiredNames: string[];
  events?: SportEvent[];
}): OneTakePlan | null {
  if (!segments.length || timings.length !== segments.length) return null;
  const names = [...new Set(requiredNames.filter(name => name.trim()))];
  const essential = (index: number) => {
    const segment = segments[index];
    return isGoal(segment) ||
      names.some(name => mentionsName(segment.spokenText, name)) ||
      // Same protection as the per-line fitter (adaptiveVoiceTracks isEssential),
      // including the selected player's featured actions in Player Spotlight.
      events.some(event => Math.abs(event.timestampSeconds - segment.startSeconds) <= 0.5 &&
        (/^(shot|save|tackle|interception|skill)$/i.test(event.kind) ||
          event.actorRole === "featured" || event.recipientRole === "featured"));
  };
  // Cut points sit in the natural pause between phrases, capped so a long
  // breath in the take is not carried into the clip.
  const cuts = timings.map((timing, i) => {
    const previousEnd = i > 0 ? timings[i - 1].speechEnd : 0;
    const nextStart = timings[i + 1]?.speechStart ?? takeDuration;
    const cutStart = Math.max(i > 0 ? (previousEnd + timing.speechStart) / 2 : 0, timing.speechStart - LEAD_IN_SECONDS);
    const cutEnd = Math.min(i < timings.length - 1 ? (timing.speechEnd + nextStart) / 2 : takeDuration,
      timing.speechEnd + TAIL_SECONDS);
    return { cutStart, cutEnd, lead: timing.speechStart - cutStart };
  });
  const clipEnd = clipDuration - END_PADDING_SECONDS;

  const attempt = (tempo: number): OneTakePlan | null => {
    const placed: PlannedPiece[] = [];
    const dropped: number[] = [];
    for (const [index, segment] of segments.entries()) {
      const { cutStart, cutEnd, lead: rawLead } = cuts[index];
      const lead = rawLead / tempo;
      const length = (cutEnd - cutStart) / tempo;
      let placeAt: number;
      if (isGoal(segment)) {
        // Premium goal lines: the goal WORD lands just after the crossing; the
        // build-up words before it may start earlier. Other locked lines start
        // at their written moment.
        const call = mustCall(segment);
        const goalOffset = timings[index].goalWordOffset;
        const speechAt = call?.kind === "goal" && goalOffset !== undefined
          ? call.at + GOAL_WORD_LEAD - goalOffset / tempo
          : segment.startSeconds;
        if (speechAt - lead < -0.01) return null;
        placeAt = Math.max(0, speechAt - lead);
        // The goal is fixed: earlier optional phrases make way for it.
        while (placed.length && placed[placed.length - 1].end > placeAt + 0.01) {
          const last = placed[placed.length - 1];
          if (essential(last.index)) return null;
          dropped.push(placed.pop()!.index);
        }
      } else {
        const cursor = placed.at(-1)?.end ?? 0;
        placeAt = Math.max(0, segment.startSeconds - lead, cursor);
        if (placeAt + lead - segment.startSeconds > MAX_LATENESS_SECONDS) {
          if (essential(index)) return null;
          dropped.push(index);
          continue;
        }
      }
      let end = placeAt + length;
      if (end > clipEnd) {
        // Trim the tail pause before giving up on the phrase.
        end = placeAt + lead + (timings[index].speechEnd - timings[index].speechStart) / tempo + 0.03;
        if (end > clipEnd) {
          if (essential(index)) return null;
          dropped.push(index);
          continue;
        }
      }
      placed.push({ index, cutStart, cutEnd: cutStart + (end - placeAt) * tempo, placeAt, end });
    }
    if (!placed.length) return null;
    for (const name of names) {
      if (!placed.some(piece => mentionsName(segments[piece.index].spokenText, name))) return null;
    }
    return { tempo, pieces: placed, dropped: dropped.sort((a, b) => a - b) };
  };

  // Prefer keeping every phrase; among plans that must drop, keep the most
  // phrases at the most natural speed.
  let best: OneTakePlan | null = null;
  for (const tempo of TEMPO_LADDER) {
    const plan = attempt(tempo);
    if (!plan) continue;
    if (!plan.dropped.length) return plan;
    if (!best || plan.dropped.length < best.dropped.length) best = plan;
  }
  return best;
}

/** Default lateness allowed for a matched A/B: speech may start at most this long after the baseline. */
export const MATCHED_START_TOLERANCE_SECONDS = 0.25;

export type MatchedComparisonReport = {
  matched: boolean;
  reasons: string[];
  tempo: number;
  phrases: Array<{ index: number; baselineStart: number; oneTakeSpeechStart: number | null; offsetSeconds: number | null }>;
};

/**
 * A/B-only gate (production planning is unchanged): a one-take result counts
 * as a matched comparison only if EVERY baseline phrase survives, in order,
 * and its alignment-derived speech start is within tolerance of the baseline.
 * Any speed adjustment is reported, never hidden.
 */
export function checkMatchedComparison({
  plan, timings, segments, toleranceSeconds = MATCHED_START_TOLERANCE_SECONDS,
}: {
  plan: OneTakePlan;
  timings: PhraseTiming[];
  segments: CommentarySegment[];
  toleranceSeconds?: number;
}): MatchedComparisonReport {
  const reasons: string[] = [];
  if (plan.dropped.length) reasons.push(`dropped_phrases:${plan.dropped.join(",")}`);
  const order = plan.pieces.map(piece => piece.index);
  if (order.some((index, i) => i > 0 && index <= order[i - 1])) reasons.push("phrases_out_of_order");
  const phrases = segments.map((segment, index) => {
    const piece = plan.pieces.find(p => p.index === index);
    if (!piece) return { index, baselineStart: segment.startSeconds, oneTakeSpeechStart: null, offsetSeconds: null };
    const speechStart = piece.placeAt + (timings[index].speechStart - piece.cutStart) / plan.tempo;
    const offset = Math.round((speechStart - segment.startSeconds) * 1000) / 1000;
    if (Math.abs(offset) > toleranceSeconds) reasons.push(`phrase_${index}_offset_${offset}s`);
    return { index, baselineStart: segment.startSeconds, oneTakeSpeechStart: Math.round(speechStart * 1000) / 1000, offsetSeconds: offset };
  });
  if (plan.pieces.length !== segments.length) reasons.push(`kept_${plan.pieces.length}_of_${segments.length}`);
  return { matched: reasons.length === 0, reasons: [...new Set(reasons)], tempo: plan.tempo, phrases };
}

export type OneTakeTrack = {
  path: string;
  startSeconds: number;
  segment: CommentarySegment;
  /** Clip time at which the goal word is actually heard (goal lines only). */
  goalWordAt?: number;
  /** Clip time at which the first word is actually heard. */
  speechAt?: number;
  /** Measured peak level of this piece of audio (dB). */
  maxVolumeDb?: number;
  /** Speed-up applied to fit (1 = as recorded). */
  tempo?: number;
};

/**
 * Live render: one provider call for the whole take, then local cutting.
 * Returns null (caller falls back to per-line) whenever the take cannot be
 * placed without breaking a delivery rule.
 */
export async function renderOneTakeVoice({
  language, workDir, segments, voiceId, personality, clipDuration, requiredNames, events = [],
  synthesize, probeDuration, measureLoudness, onPlan, matchedComparison,
}: {
  language: CommentaryLanguage;
  workDir: string;
  segments: CommentarySegment[];
  voiceId: string;
  personality: CommentaryPersonality;
  clipDuration: number;
  requiredNames: string[];
  events?: SportEvent[];
  synthesize: (input: { voiceId: string; text: string; personality: CommentaryPersonality; language: CommentaryLanguage })
    => Promise<{ audio: Buffer; alignment: Alignment }>;
  probeDuration: (filePath: string) => Promise<number>;
  /** Peak level in dB of an extracted piece (silence guard). */
  measureLoudness: (filePath: string) => Promise<number>;
  onPlan?: (details: Record<string, unknown>) => void;
  /** A/B only: refuse unless every phrase survives at matching times. */
  matchedComparison?: { toleranceSeconds?: number; onReport: (report: MatchedComparisonReport) => void };
}): Promise<OneTakeTrack[] | null> {
  const ordered = [...segments].filter(segment => cleanText(segment.spokenText))
    .sort((a, b) => a.startSeconds - b.startSeconds);
  if (!ordered.length) return null;
  const { goalCallStyle } = getCommentaryVoicePerformance(voiceId);
  const { text, phrases } = buildOneTakeScript(ordered, personality, goalCallStyle);
  if (text.length > MAX_TAKE_CHARACTERS) {
    onPlan?.({ outcome: "fallback", reason: "take_too_long", characters: text.length });
    return null;
  }

  const { audio, alignment } = await synthesize({ voiceId, text, personality, language });
  const takePath = path.join(workDir, "one-take.mp3");
  await writeFile(takePath, audio);
  const takeDuration = await probeDuration(takePath);
  const goalWords = ordered.map((segment, i) =>
    mustCall(segment)?.kind === "goal" ? goalCry(phrases[i], language) : undefined);
  const timings = locatePhrases(alignment, phrases, goalWords);
  if (!timings) {
    onPlan?.({ outcome: "fallback", reason: "alignment_unmatched" });
    return null;
  }
  const plan = planOneTakePieces({ timings, segments: ordered, takeDuration, clipDuration, requiredNames, events });
  if (!plan) {
    onPlan?.({ outcome: "fallback", reason: "no_valid_placement", takeDuration });
    return null;
  }
  if (matchedComparison) {
    const report = checkMatchedComparison({
      plan, timings, segments: ordered, toleranceSeconds: matchedComparison.toleranceSeconds,
    });
    matchedComparison.onReport(report);
    if (!report.matched) {
      onPlan?.({ outcome: "not_a_matched_comparison", reasons: report.reasons, tempo: plan.tempo });
      return null;
    }
  }

  const tracks: OneTakeTrack[] = [];
  for (const piece of plan.pieces) {
    const piecePath = path.join(workDir, `one-take-piece-${piece.index}.wav`);
    const outSeconds = piece.end - piece.placeAt;
    const fade = Math.min(0.03, outSeconds / 4);
    // Cut first and reset timestamps to the piece itself, THEN speed/fade.
    // (Fading on the take's own timeline silenced every later piece.)
    const filters = [
      `atrim=start=${piece.cutStart.toFixed(3)}:end=${piece.cutEnd.toFixed(3)}`,
      "asetpts=PTS-STARTPTS",
      ...(plan.tempo !== 1 ? [`atempo=${plan.tempo.toFixed(4)}`] : []),
      `afade=t=in:d=${Math.min(0.015, outSeconds / 4).toFixed(3)}`,
      `afade=t=out:st=${Math.max(0, outSeconds - fade).toFixed(3)}:d=${fade.toFixed(3)}`,
    ];
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", takePath,
      "-af", filters.join(","),
      "-ar", "44100", "-ac", "2", piecePath,
    ], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    const duration = await probeDuration(piecePath);
    if (!(duration > 0) || piece.placeAt + duration > clipDuration - END_PADDING_SECONDS + 0.02) {
      onPlan?.({ outcome: "fallback", reason: "piece_overruns_clip", index: piece.index });
      return null;
    }
    // Silence guard: a piece that is not audible fails the whole take.
    const maxVolumeDb = await measureLoudness(piecePath);
    if (!(maxVolumeDb > SILENT_DB)) {
      onPlan?.({ outcome: "fallback", reason: "silent_piece", index: piece.index, maxVolumeDb });
      return null;
    }
    const timing = timings[piece.index];
    const toClip = (takeSeconds: number) => piece.placeAt + (takeSeconds - piece.cutStart) / plan.tempo;
    tracks.push({
      path: piecePath,
      startSeconds: piece.placeAt,
      speechAt: toClip(timing.speechStart),
      maxVolumeDb,
      ...(timing.goalWordOffset !== undefined ? { goalWordAt: toClip(timing.speechStart + timing.goalWordOffset) } : {}),
      segment: {
        ...ordered[piece.index],
        spokenText: phrases[piece.index],
        startSeconds: piece.placeAt,
        targetDurationSeconds: Math.round(duration * 100) / 100,
      },
    });
  }
  onPlan?.({ outcome: "one_take", tempo: plan.tempo, kept: plan.pieces.length, dropped: plan.dropped, takeDuration });
  return tracks;
}
