import type {
  CommentaryPersonality,
  SportEvent,
} from "@workspace/db";
import type { GoalCallStyle } from "./voiceCatalogue";

/** Bump whenever speech model, settings, or direction changes. */
export const BROADCAST_VOICE_VERSION = 10;

export function broadcastSpeechRequest({
  text,
  personality,
  delivery,
  language = "en",
  goalCallStyle = "classic",
  voiceSpeed = 1.04,
}: {
  text: string;
  personality: CommentaryPersonality;
  delivery: string;
  language?: string;
  goalCallStyle?: GoalCallStyle;
  voiceSpeed?: number;
}) {
  const verifiedGoalCall = /CONFIRMED_GOAL_CALL/i.test(delivery);
  const tags = performanceTags({ personality, delivery, goalCallStyle });

  return {
    // Expressive V3 supports non-spoken performance tags. Never silently
    // downgrade to a narration model if the account rejects it.
    model_id: "eleven_v3",
    language_code: language === "pt-BR" ? "pt" : language,
    text: `${tags.join(" ")} ${text.replace(/\[[^\]]*\]/g, "").trim()}`.trim(),
    voice_settings: {
      // V3's Natural setting; arbitrary intermediate values are not supported.
      stability: 0.5,
      similarity_boost: 0.75,
      speed: verifiedGoalCall ? Math.min(voiceSpeed, 1.02) : voiceSpeed,
    },
  };
}

/** The writer's direction, as premiumWriter's knownVoiceTags lets it through: short plain words. */
const DIRECTABLE_TAG = /^[a-z]+(?:[ -][a-z]+){0,2}$/;

/** Eleven v3 performance tags for one line; shared by per-line and one-take synthesis. */
export function performanceTags({
  personality,
  delivery,
  goalCallStyle = "classic",
}: {
  personality: CommentaryPersonality;
  delivery: string;
  goalCallStyle?: GoalCallStyle;
}): string[] {
  const verifiedGoalCall = /CONFIRMED_GOAL_CALL/i.test(delivery);
  // The writer's own direction comes first; a confirmed goal call never goes quiet.
  const directed = delivery.match(/;\s*voice=([a-z +-]+)/i)?.[1].toLowerCase().split("+").map(t => t.trim())
    .filter(tag => tag.length >= 2 && tag.length <= 24 && DIRECTABLE_TAG.test(tag)).slice(0, 2) ?? [];
  if (directed.length) {
    const tags = directed.map(tag => `[${tag}]`);
    if (verifiedGoalCall && !directed.some(tag => tag === "excited" || tag === "shouts")) tags.unshift("[excited]");
    return tags;
  }
  const peak = verifiedGoalCall || /explosive|crescendo|soaring|shout|ecstatic|sudden burst/i.test(delivery);
  const building = /urgent|rising|anticipat|dramatic|building|excit|play.by.play|flowing/i.test(delivery);
  const tags: string[] = [];
  if (peak || building) tags.push("[excited]");
  const highEnergyGoalStyle = ["explosive", "rapid", "gritty", "dramatic"].includes(goalCallStyle);
  if ((verifiedGoalCall && highEnergyGoalStyle) || (peak && personality === "epic")) {
    tags.push("[shouts]");
  }
  if (!peak && !building && personality === "hilarious" && !delivery.startsWith("PERSONALISATION_LABEL")) tags.push("[mischievously]");
  return tags;
}

export function isCommentaryVoice(metadata: string, gender: string): boolean {
  // Product shortlist, not the provider's entire narration catalogue.
  return gender === "male" &&
    /sport|commentator|commentary|energetic|hyped|broadcast|dominant|fierce/i.test(metadata) &&
    !/comfort|storytell|audiobook|laid.back|sooth/i.test(metadata);
}

/** Provider metadata prioritizes energetic voices without hiding other choices. */
export function broadcastVoiceRank(metadata: string): number {
  let score = 0;
  if (/sport|commentator|commentary/i.test(metadata)) score += 12;
  if (/energetic|hyped|enthusias/i.test(metadata)) score += 8;
  if (/broadcast/i.test(metadata)) score += 4;
  if (/narrat|storytell|audiobook|relaxed|laid.back|sooth|comfort/i.test(metadata)) score -= 6;
  return score;
}

/**
 * Neutral crowd excitement, not a goal announcement. Use only verified
 * event kinds (never a description that merely says "towards goal").
 */
export function planCrowdReactions(
  events: SportEvent[],
  clipDuration: number,
): number[] {
  return planCrowdReactionCues(events, clipDuration).map(cue => cue.startSeconds);
}

export type CrowdReactionCue = {
  startSeconds: number;
  kind: "goal" | "action";
  gain: number;
  durationSeconds: number;
};

/**
 * Goal roars take priority over a nearby shot/save sting. A spacing filter
 * must never mute the decisive goal just because its shot fired first.
 */
export function planCrowdReactionCues(events: SportEvent[], clipDuration: number): CrowdReactionCue[] {
  const candidates = events.filter(event => event.confidence >= 0.7 &&
    Number.isFinite(event.timestampSeconds) && event.timestampSeconds >= 0 &&
    event.timestampSeconds < clipDuration - 0.1)
    .map(event => ({ event, kind: event.kind.toLowerCase().replace(/[_-]/g, " ").trim() }))
    .filter(({ kind }) => /^(goal|goal scored|shot|shot on target|shot on goal|save|goalkeeper save|shot saved|shot blocked|bicycle kick|overhead kick)$/.test(kind))
    .sort((a, b) => a.event.timestampSeconds - b.event.timestampSeconds);
  const goals = candidates.filter(({ kind }) => /^(goal|goal scored)$/.test(kind))
    .filter((item, index, all) => index === 0 ||
      item.event.timestampSeconds - all[index - 1].event.timestampSeconds > 2);
  const result: CrowdReactionCue[] = goals.map(({ event }) => ({
    startSeconds: event.timestampSeconds, kind: "goal", gain: 0.8,
    durationSeconds: Math.min(6, clipDuration - event.timestampSeconds),
  }));
  for (const { event, kind } of candidates) {
    if (/^(goal|goal scored)$/.test(kind)) continue;
    if (result.some(cue => Math.abs(cue.startSeconds - event.timestampSeconds) < 3)) continue;
    result.push({ startSeconds: event.timestampSeconds, kind: "action", gain: 0.4,
      durationSeconds: Math.min(2.2, clipDuration - event.timestampSeconds) });
  }
  return result.sort((a, b) => a.startSeconds - b.startSeconds);
}
