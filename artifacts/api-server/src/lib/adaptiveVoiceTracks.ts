import type { CommentarySegment, SportEvent } from "@workspace/db";
import { mentionsName } from "./commentaryPersonalisation";
import { type CommentaryLanguage } from "./commentaryLanguage";
import { verifiedGoalCall, getCommentaryVoicePerformance } from "./voiceCatalogue";
import { goalCry } from "./goalPerformance";
import { countWords, END_PADDING_SECONDS, LINE_GAP_SECONDS, MIN_SLOT_SECONDS, planVoiceSlots, type VoiceSlot } from "./voiceTiming";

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
}): Promise<{
  lines: FittedVoiceLine[];
  omitted: Array<{ index: number; reason: string }>;
  recovered: number;
  /** Quality compromises accepted instead of failing a paid clip. */
  degraded: string[];
}> {
  const slots = planVoiceSlots(segments, clipDuration);
  let lines: FittedVoiceLine[] = [];
  const omitted: Array<{ index: number; reason: string }> = [];
  let recovered = 0;
  const degraded: string[] = [];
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
    // A timestamp marks when an action becomes speakable, not an inflexible
    // deadline for the preceding phrase. Let adjacent tiny calls share time,
    // using measured audio to start the next one. Nothing moves earlier and a
    // verified goal remains a fixed boundary. Keep reaction lag bounded rather
    // than queueing stale play-by-play behind a long take.
    const previous = lines.at(-1);
    const start = isGoal(slot.segment) ? slot.segment.startSeconds : Math.max(
      slot.segment.startSeconds,
      previous ? previous.segment.startSeconds + previous.duration + LINE_GAP_SECONDS : 0,
    );
    const nextGoal = slots.find(other => isGoal(other.segment) &&
      other.segment.startSeconds > slot.segment.startSeconds)?.segment.startSeconds;
    const hardEnd = Math.min(clipDuration - END_PADDING_SECONDS,
      nextGoal === undefined ? Infinity : nextGoal - LINE_GAP_SECONDS);
    const next = slots[slot.index + 1];
    const wordsPerSecond = language === "es" || language === "pt-BR" ? 3 : 2.7;
    const phraseSeconds = Math.min(2.5, countWords(slot.segment.spokenText) / wordsPerSecond + 0.25);
    const allowReflow = !isGoal(slot.segment) && slot.slotSeconds < phraseSeconds;
    const end = allowReflow
      ? Math.min(hardEnd, start + phraseSeconds,
        next ? next.segment.startSeconds + 1.25 - LINE_GAP_SECONDS : hardEnd)
      : Math.min(hardEnd, slot.segment.startSeconds + slot.slotSeconds);
    const speakingSlot = {
      ...slot, segment: { ...slot.segment, startSeconds: start },
      slotSeconds: Math.max(0, end - start),
    };
    const result: VoiceFitResult = !isGoal(slot.segment) && start - slot.segment.startSeconds > 1.25
      ? { ok: false, reason: "action_too_late" }
      : speakingSlot.slotSeconds < MIN_SLOT_SECONDS
        ? { ok: false, reason: "slot_too_short" }
        : await checkedFit(speakingSlot, names.filter(name => mentionsName(slot.segment.spokenText, name)));
    if (result.ok) lines.push(result.value);
    else omitted.push({ index: slot.index, reason: result.reason });
    await onProgress?.(slot.index + 1, slots.length);
  }

  // A planned neighbour may itself have been omitted. Reuse the real free
  // window before discarding the build-up: keep the original action timestamp,
  // never overlap a kept line, and never speak across the next goal anchor.
  for (const slot of slots.filter(slot => !isGoal(slot.segment))) {
    if (!omitted.some(item => item.index === slot.index)) continue;
    const start = slot.segment.startSeconds;
    if (lines.some(line => line.segment.startSeconds <= start &&
      line.segment.startSeconds + line.duration + LINE_GAP_SECONDS > start)) continue;
    const nextKept = lines.filter(line => line.segment.startSeconds > start)
      .reduce((end, line) => Math.min(end, line.segment.startSeconds - LINE_GAP_SECONDS),
        clipDuration - END_PADDING_SECONDS);
    const nextGoal = slots.filter(other => isGoal(other.segment) && other.segment.startSeconds > start)
      .reduce((end, other) => Math.min(end, other.segment.startSeconds - LINE_GAP_SECONDS), nextKept);
    const seconds = nextGoal - start;
    if (seconds <= slot.slotSeconds + 0.25) continue;
    const result = await checkedFit({ ...slot, slotSeconds: seconds },
      names.filter(name => mentionsName(slot.segment.spokenText, name)));
    if (!result.ok) continue;
    lines.push(result.value);
    omitted.splice(omitted.findIndex(item => item.index === slot.index), 1);
    recovered++;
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
    // Never move a goal call earlier. If no airtime exists at its real moment
    // (e.g. a goal on the final frame), deliver the clip with the crowd
    // reaction alone rather than failing a paid order.
    if (seconds < MIN_SLOT_SECONDS) {
      degraded.push(`goal_call_omitted_at_${start}`);
      continue;
    }
    const result = await checkedFit({
      index: rescueIndex++, slotSeconds: seconds,
      segment: { ...slot.segment, spokenText: verifiedGoalCall(language, getCommentaryVoicePerformance(voiceId).goalCallStyle, seconds) },
    }, []);
    if (!result.ok) {
      degraded.push(`goal_call_omitted_at_${start}`);
      continue;
    }
    const end = start + result.value.duration;
    lines = lines.filter(line => line.segment.startSeconds + line.duration + LINE_GAP_SECONDS <= start ||
      line.segment.startSeconds >= end + LINE_GAP_SECONDS);
    lines.push(result.value);
    recovered++;
  }

  // Recovery levels: use free air only; then displace optional chatter; as a
  // last resort displace any line that is neither a goal call nor carries a
  // supplied name (e.g. a shot or tackle call). Names outrank those calls.
  type Level = "free" | "essential" | "names_and_goals";
  const carriesName = (line: FittedVoiceLine) => names.some(name => mentionsName(line.segment.spokenText, name));
  const placeNames = async (group: string[], level: Level): Promise<boolean> => {
    const anchors = level === "free"
      ? lines
      : level === "essential"
        ? lines.filter(isEssential)
        : lines.filter(line => isGoal(line.segment) || carriesName(line));
    const gaps = freeVoiceGaps(anchors, clipDuration);
    if (primaryPlayerName && group.includes(primaryPlayerName)) {
      gaps.sort((a, b) => a.start - b.start || b.seconds - a.seconds);
    }
    for (const gap of gaps.slice(0, level === "names_and_goals" ? 6 : 2)) {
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
  for (const level of ["free", "essential", "names_and_goals"] as const) {
    const missing = missingNames();
    if (!missing.length) break;
    if (await placeNames(missing, level)) break;
    if (missing.length > 1) {
      for (const name of missing) {
        if (missingNames().includes(name)) await placeNames([name], level);
      }
    }
  }

  if (!lines.length) throw new Error("VOICE_NO_LINES_FIT");
  lines.sort((a, b) => a.segment.startSeconds - b.segment.startSeconds);
  // Final safety net: resolve any overlap by keeping the more essential line
  // (earlier wins a tie) instead of failing the whole clip.
  const resolved: FittedVoiceLine[] = [];
  for (const line of lines) {
    const previous = resolved.at(-1);
    if (!previous || previous.segment.startSeconds + previous.duration <=
      line.segment.startSeconds - LINE_GAP_SECONDS + 0.01) {
      resolved.push(line);
      continue;
    }
    degraded.push(`overlap_resolved_at_${line.segment.startSeconds}`);
    if (isEssential(line) && !isEssential(previous)) resolved[resolved.length - 1] = line;
  }
  lines = resolved;
  // Spoken names are a paid requirement: never deliver an anonymous clip as
  // a success. The customer can retry free of charge.
  if (missingNames().length) throw new Error("PERSONALISATION_DID_NOT_FIT");
  return { lines, omitted, recovered, degraded };
}
