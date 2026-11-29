import type { CommentarySegment } from "@workspace/db";

/** Silence kept between one line ending and the next line starting. */
export const LINE_GAP_SECONDS = 0.15;
/** Small tail kept before the clip ends so the final word is not clipped. */
export const END_PADDING_SECONDS = 0.05;
/** Slots shorter than this cannot hold an intelligible line. */
export const MIN_SLOT_SECONDS = 0.5;
/** Fastest playback speed-up applied to a line before it sounds unnatural. */
export const MAX_TEMPO_FACTOR = 1.18;
/** Prefer rewriting over noticeably accelerating the approved voice. */
export const NATURAL_TEMPO_FACTOR = 1.08;

export function acceptVoiceTempo(factor: number | null, finalAttempt: boolean): boolean {
  return factor !== null && factor <= (finalAttempt ? MAX_TEMPO_FACTOR : NATURAL_TEMPO_FACTOR);
}

export type VoiceSlot = {
  index: number;
  segment: CommentarySegment;
  slotSeconds: number;
};

/**
 * The real speaking window for each line is the time until the next line
 * starts (or the clip ends) — not the model's duration estimate.
 */
export function planVoiceSlots(
  segments: CommentarySegment[],
  clipDurationSeconds: number,
): VoiceSlot[] {
  const ordered = segments
    .filter(
      (segment) =>
        Number.isFinite(segment.startSeconds) &&
        segment.startSeconds >= 0 &&
        segment.startSeconds < clipDurationSeconds &&
        segment.spokenText.trim().length > 0,
    )
    .sort((a, b) => a.startSeconds - b.startSeconds);

  return ordered.map((segment, index) => {
    const next = ordered[index + 1];
    const end = next
      ? Math.min(next.startSeconds, clipDurationSeconds) - LINE_GAP_SECONDS
      : clipDurationSeconds - END_PADDING_SECONDS;
    return {
      index,
      segment,
      slotSeconds: Math.max(0, end - segment.startSeconds),
    };
  });
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Speed-up factor that makes the audio fit, or null if it would sound rushed. */
export function tempoFactorToFit(
  durationSeconds: number,
  slotSeconds: number,
): number | null {
  if (durationSeconds <= slotSeconds) return 1;
  if (slotSeconds <= 0) return null;
  const factor = (durationSeconds / slotSeconds) * 1.02;
  return factor <= MAX_TEMPO_FACTOR ? factor : null;
}

/**
 * Word budget for a shorter rewrite, based on the voice's measured pace for
 * this exact line. Returns 0 when the line cannot be shortened further.
 */
export function shortenedWordBudget(
  text: string,
  spokenDurationSeconds: number,
  slotSeconds: number,
): number {
  const words = countWords(text);
  if (words <= 1 || spokenDurationSeconds <= 0) return 0;
  const wordsPerSecond = words / spokenDurationSeconds;
  const budget = Math.floor(slotSeconds * 0.9 * wordsPerSecond);
  return Math.min(words - 1, Math.max(1, budget));
}
