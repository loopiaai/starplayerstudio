import type { CommentarySegment, SportEvent } from "@workspace/db";
import { mentionsName } from "./commentaryPersonalisation";
import { type CommentaryLanguage } from "./commentaryLanguage";
import { verifiedGoalCall, getCommentaryVoicePerformance } from "./voiceCatalogue";
import { goalCry } from "./goalPerformance";
import { END_PADDING_SECONDS, LINE_GAP_SECONDS, MIN_SLOT_SECONDS, planVoiceSlots, type VoiceSlot } from "./voiceTiming";

export type FittedVoiceLine = { path: string; duration: number; segment: CommentarySegment };
export type VoiceFitResult = { ok: true; value: FittedVoiceLine } | { ok: false; reason: string };
type Gap = { start: number; seconds: number };
const isGoal = (segment: CommentarySegment) => segment.delivery.startsWith("CONFIRMED_GOAL_CALL");

/** Measured audio, not estimated text speed, owns the final timeline. */
export function freeVoiceGaps(lines: FittedVoiceLine[], clipDuration: number): Gap[] {
  const gaps: Gap[] = [];
  let cursor = 0;
  for (const line of [...lines].sort((a, b) => a.segment.startSeconds - b.segment.startSeconds)) {
    const end = line.segment.startSeconds - LINE_GAP_SECONDS;
    if (end - cursor >= MIN_SLOT_SECONDS) gaps.push({ start: cursor, seconds: end - cursor });
    cursor = Math.max(cursor, line.segment.startSeconds + line.duration + LINE_GAP_SECONDS);
  }
  const end = clipDuration - END_PADDING_SECONDS;
  if (end - cursor >= MIN_SLOT_SECONDS) gaps.push({ start: cursor, seconds: end - cursor });
  return gaps.sort((a, b) => b.seconds - a.seconds || a.start - b.start);
}

/**
 * Keep successful lines, then recover essential speech into actual free air.
 * Names are neutral highlight labels, never new claims about an unknown actor.
 * Only optional calls may be displaced; goal times and spoken names are protected.
 */
export async function fitAdaptiveVoiceTracks({
  segments, clipDuration, requiredNames, primaryPlayerName = null, language, voiceId, events = [], fit, onProgress,
}: {
  segments: CommentarySegment[];
  clipDuration: number;
  requiredNames: string[];
  primaryPlayerName?: string | null;
  language: CommentaryLanguage;
  voiceId: string;
  events?: SportEvent[];
  fit: (slot: VoiceSlot, protectedNames: string[]) => Promise<VoiceFitResult>;
  onProgress?: (completed: number, total: number) => Promise<void>;
}): Promise<{ lines: FittedVoiceLine[]; omitted: Array<{ index: number; reason: string }>; recovered: number }> {
  const slots = planVoiceSlots(segments, clipDuration);
  let lines: FittedVoiceLine[] = [];
  const omitted: Array<{ index: number; reason: string }> = [];
  let recovered = 0;
  let rescueIndex = segments.length + 100;
  const names = [...new Set(requiredNames.filter(name => name.trim()))];
  const missingNames = () => names.filter(name => !lines.some(line => mentionsName(line.segment.spokenText, name)));
  const isEssential = (line: FittedVoiceLine) => isGoal(line.segment) ||
    names.some(name => mentionsName(line.segment.spokenText, name)) ||
    events.some(event => Math.abs(event.timestampSeconds - line.segment.startSeconds) <= 0.5 &&
      (/^(shot|save|tackle|interception|skill)$/i.test(event.kind) ||
        event.actorRole === "featured" || event.recipientRole === "featured"));
  const checkedFit = async (slot: VoiceSlot, protectedNames: string[]): Promise<VoiceFitResult> => {
    const result = await fit(slot, protectedNames);
    if (!result.ok) return result;
    const { duration, segment } = result.value;
    // Do not trust an adapter or stale cache to bypass final delivery invariants.
    if (!(duration > 0) || duration > slot.slotSeconds + 0.01 ||
      segment.startSeconds !== slot.segment.startSeconds ||
      segment.startSeconds + duration > clipDuration - END_PADDING_SECONDS + 0.01 ||
      (isGoal(slot.segment) && !goalCry(segment.spokenText, language)) ||
      protectedNames.some(name => !mentionsName(segment.spokenText, name))) {
      return { ok: false, reason: "invalid_fitted_line" };
    }
    return result;
  };

  for (const slot of slots) {
    const result = await checkedFit(slot, names.filter(name => mentionsName(slot.segment.spokenText, name)));
    if (result.ok) lines.push(result.value);
    else omitted.push({ index: slot.index, reason: result.reason });
    await onProgress?.(slot.index + 1, slots.length);
  }

  // A long or late goal must not silently disappear after timing adaptation.
  for (const slot of slots.filter(slot => isGoal(slot.segment))) {
    if (lines.some(line => isGoal(line.segment) && line.segment.startSeconds === slot.segment.startSeconds)) continue;
    const start = slot.segment.startSeconds;
    const nextAction = events.filter(event => event.confidence >= 0.7 &&
      event.timestampSeconds > start + 0.5 &&
      !/^(celebration|reaction|goal|goal scored)$/i.test(event.kind))
      .reduce((end, event) => Math.min(end, event.timestampSeconds - LINE_GAP_SECONDS), clipDuration - END_PADDING_SECONDS);
    const nextGoal = slots.filter(other => isGoal(other.segment) && other.segment.startSeconds > start)
      .reduce((end, other) => Math.min(end, other.segment.startSeconds - LINE_GAP_SECONDS), nextAction);
    const seconds = nextGoal - start;
    if (seconds < MIN_SLOT_SECONDS) throw new Error("VOICE_GOAL_DID_NOT_FIT");
    const result = await checkedFit({
      index: rescueIndex++, slotSeconds: seconds,
      segment: { ...slot.segment, spokenText: verifiedGoalCall(language, getCommentaryVoicePerformance(voiceId).goalCallStyle, seconds) },
    }, []);
    if (!result.ok) throw new Error("VOICE_GOAL_DID_NOT_FIT");
    const end = start + result.value.duration;
    lines = lines.filter(line => line.segment.startSeconds + line.duration + LINE_GAP_SECONDS <= start ||
      line.segment.startSeconds >= end + LINE_GAP_SECONDS);
    lines.push(result.value);
    recovered++;
  }

  const placeNames = async (group: string[], essentialOnly: boolean): Promise<boolean> => {
    const anchors = essentialOnly
      ? lines.filter(isEssential)
      : lines;
    const gaps = freeVoiceGaps(anchors, clipDuration);
    if (primaryPlayerName && group.includes(primaryPlayerName)) {
      gaps.sort((a, b) => a.start - b.start || b.seconds - a.seconds);
    }
    for (const gap of gaps.slice(0, 2)) {
      const result = await checkedFit({
        index: rescueIndex++, slotSeconds: gap.seconds,
        segment: {
          startSeconds: gap.start, targetDurationSeconds: gap.seconds,
          spokenText: `${group.join(". ")}.`,
          delivery: "PERSONALISATION_LABEL; natural, concise highlight introduction; clear names, no pause or shout",
        },
      }, group);
      if (!result.ok) continue;
      const end = gap.start + result.value.duration;
      lines = lines.filter(line => line.segment.startSeconds + line.duration + LINE_GAP_SECONDS <= gap.start ||
        line.segment.startSeconds >= end + LINE_GAP_SECONDS);
      lines.push(result.value);
      recovered++;
      return true;
    }
    return false;
  };
  for (const essentialOnly of [false, true]) {
    const missing = missingNames();
    if (!missing.length) break;
    if (await placeNames(missing, essentialOnly)) break;
    if (missing.length > 1) {
      for (const name of missing) {
        if (missingNames().includes(name)) await placeNames([name], essentialOnly);
      }
    }
  }

  if (!lines.length) throw new Error("VOICE_NO_LINES_FIT");
  if (missingNames().length) throw new Error("PERSONALISATION_DID_NOT_FIT");
  lines.sort((a, b) => a.segment.startSeconds - b.segment.startSeconds);
  for (let index = 1; index < lines.length; index++) {
    if (lines[index - 1].segment.startSeconds + lines[index - 1].duration >
      lines[index].segment.startSeconds - LINE_GAP_SECONDS + 0.01) throw new Error("VOICE_TIMELINE_OVERLAP");
  }
  return { lines, omitted, recovered };
}
