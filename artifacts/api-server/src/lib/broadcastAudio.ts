import type {
  CommentaryPersonality,
  SportEvent,
} from "@workspace/db";
import type { GoalCallStyle } from "./voiceCatalogue";

/** Bump whenever speech model, settings, or direction changes. */
export const BROADCAST_VOICE_VERSION = 7;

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
  const peak = verifiedGoalCall || /explosive|crescendo|soaring|shout|ecstatic|sudden burst/i.test(delivery);
  const building = /urgent|rising|anticipat|dramatic|building|excit/i.test(delivery);
  const tags: string[] = [];
  if (peak || building) tags.push("[excited]");
  const highEnergyGoalStyle = ["explosive", "rapid", "gritty", "dramatic"].includes(goalCallStyle);
  if ((verifiedGoalCall && highEnergyGoalStyle) || (peak && personality === "epic")) {
    tags.push("[shouts]");
  }
  if (!peak && !building && personality === "hilarious" && !delivery.startsWith("PERSONALISATION_LABEL")) tags.push("[mischievously]");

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
  const times = events
    .filter((event) => {
      const kind = event.kind.toLowerCase().replace(/[_-]/g, " ").trim();
      return event.confidence >= 0.7 &&
        Number.isFinite(event.timestampSeconds) &&
        event.timestampSeconds >= 0 &&
        event.timestampSeconds < clipDuration - 0.4 &&
        /^(goal|goal scored|shot|shot on target|shot on goal|save|goalkeeper save|shot saved|shot blocked|bicycle kick|overhead kick)$/.test(kind);
    })
    .map((event) => event.timestampSeconds)
    .sort((a, b) => a - b);
  const spaced: number[] = [];
  for (const time of times) {
    if (time - (spaced.at(-1) ?? -Infinity) >= 4) spaced.push(time);
  }
  return spaced;
}
