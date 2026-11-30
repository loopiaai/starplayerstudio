import type { CommentarySegment, SportEvent } from "@workspace/db";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { getCommentaryVoicePerformance, verifiedGoalCall } from "./voiceCatalogue";
import { mentionsName } from "./commentaryPersonalisation";
import { countWords } from "./voiceTiming";

// Arabic: \b does not work on Arabic letters, so whole-word matching uses
// letter lookarounds. Accepts هدف/هدددف and جول/قول/غول with repeated و
// (جووووول, قووووول, غووووول), but never a fragment inside another word (يقول).
const AR_WORD_START = "(?<![\\p{L}\\p{M}])";
const AR_WORD_END = "(?![\\p{L}\\p{M}])";
const goalWord: Record<CommentaryLanguage, RegExp> = {
  en: /\bgo+a+l+\b/i,
  es: /\bgo+l+\b/i,
  "pt-BR": /\bgo+l+\b/i,
  ar: new RegExp(`${AR_WORD_START}(?:ه+د+ف+|[جقغ]و+ل+)${AR_WORD_END}`, "u"),
};
const sustainedGoal: Record<CommentaryLanguage, RegExp> = {
  en: /\bgo{3,}a+l+\b/i,
  es: /\bgo{3,}l+\b/i,
  "pt-BR": /\bgo{3,}l+\b/i,
  ar: new RegExp(`${AR_WORD_START}(?:[جقغ]و{3,}ل+|ه+د{3,}ف+)${AR_WORD_END}`, "u"),
};

export function goalCry(text: string, language: CommentaryLanguage): string | undefined {
  return text.match(goalWord[language])?.[0];
}

/** Both a held cry and rhythmic repeated cries are valid stadium delivery. */
export function hasCelebratoryGoalCall(text: string, language: CommentaryLanguage): boolean {
  if (sustainedGoal[language].test(text)) return true;
  const repeated = new RegExp(goalWord[language].source, language === "ar" ? "gu" : "gi");
  return (text.match(repeated)?.length ?? 0) >= 2;
}

/**
 * Cut an over-written celebration by whole spoken phrases first. Preserve the
 * actual celebration and contextual name clauses, not just "Goal. Name. Club".
 * Return undefined if those clauses cannot fit: the semantic rewriter then
 * gets a chance before the emergency minimal call.
 */
export function compactGoalPhrases(
  text: string, language: CommentaryLanguage, maxWords: number, protectedNames: string[],
): string | undefined {
  const phrases = text.match(/[^.!?…]+(?:[.!?…]+|$)/gu)?.map(phrase => phrase.trim()).filter(Boolean) ?? [];
  const selected = new Set<number>();
  const add = (index: number) => {
    const candidate = [...selected, index].sort((a, b) => a - b).map(i => phrases[i]).join(" ");
    if (countWords(candidate) > maxWords) return false;
    selected.add(index);
    return true;
  };
  const cryIndex = phrases.findIndex(phrase => goalCry(phrase, language));
  if (cryIndex < 0 || !add(cryIndex)) return undefined;
  for (const name of protectedNames) {
    if ([...selected].some(index => mentionsName(phrases[index], name))) continue;
    const candidates = phrases.map((phrase, index) => ({ phrase, index }))
      .filter(({ phrase }) => mentionsName(phrase, name))
      .sort((a, b) => countWords(a.phrase) - countWords(b.phrase));
    if (!candidates.some(({ index }) => add(index))) return undefined;
  }
  // Keep rhythm before incidental descriptive follow-through.
  for (const [index, phrase] of phrases.entries()) {
    if (!selected.has(index) && goalCry(phrase, language)) add(index);
  }
  for (const index of phrases.keys()) if (!selected.has(index)) add(index);
  const result = [...selected].sort((a, b) => a - b).map(index => phrases[index]).join(" ");
  if (countWords(result) >= countWords(text) ||
    (hasCelebratoryGoalCall(text, language) && !hasCelebratoryGoalCall(result, language))) return undefined;
  return result;
}

/** Reserve real airtime for a verified goal, never infer one from description text. */
export function ensureVerifiedGoalCalls({
  segments, events, durationSeconds, language, voiceId,
}: {
  segments: CommentarySegment[];
  events: SportEvent[];
  durationSeconds: number;
  language: CommentaryLanguage;
  voiceId: string;
}): CommentarySegment[] {
  const profile = getCommentaryVoicePerformance(voiceId);
  const highEnergy = ["explosive", "dramatic"].includes(profile.goalCallStyle);
  const goals = events
    .filter((event) => event.confidence >= 0.7 &&
      Number.isFinite(event.timestampSeconds) &&
      event.timestampSeconds >= 0 &&
      event.timestampSeconds < durationSeconds - 0.4 &&
      /^(goal|goal scored)$/.test(event.kind.toLowerCase().replace(/[_-]/g, " ").trim()))
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds)
    .filter((event, index, all) =>
      index === 0 || event.timestampSeconds - all[index - 1].timestampSeconds > 2);

  let result = [...segments];
  for (const event of goals) {
    const goalTime = event.timestampSeconds;
    // A new significant action must not be covered by a long celebration.
    const nextAction = events.filter(other =>
      other.confidence >= 0.7 &&
      other.timestampSeconds > goalTime + 0.5 &&
      !/^(celebration|reaction)$/i.test(other.kind))
      .reduce((end, other) => Math.min(end, other.timestampSeconds), durationSeconds);
    const end = Math.min(durationSeconds - 0.05, nextAction - 0.15, goalTime + 6);
    const available = Math.max(0.3, end - goalTime);
    const nearby = result.find(segment =>
      segment.startSeconds >= goalTime - 0.25 &&
      segment.startSeconds <= goalTime + 0.8);
    // Retain the generated, voice-specific call when it meets the performance
    // requirement. The localized fallback is only for flat or missing goal calls.
    const hasCall = nearby && goalWord[language].test(nearby.spokenText) &&
      (!highEnergy || hasCelebratoryGoalCall(nearby.spokenText, language));
    const call = hasCall ? nearby.spokenText : verifiedGoalCall(language, profile.goalCallStyle, available);
    // Preserve the model's follow-through and personalisation as part of the
    // same connected take, rather than deleting speech to reserve empty air.
    // A later goal is a hard boundary, never part of this goal's celebration.
    const followThrough = result.filter(segment => segment !== nearby &&
      segment.startSeconds >= goalTime && segment.startSeconds < end + 0.15);
    const text = [call, ...(!hasCall && nearby ? [nearby.spokenText] : []),
      ...followThrough.map(segment => segment.spokenText)].join(" ");
    result = result.filter(segment =>
      segment !== nearby &&
      (segment.startSeconds < goalTime - 0.25 || segment.startSeconds >= end + 0.15));
    result.push({
      startSeconds: goalTime,
      targetDurationSeconds: Math.max(0.3, Math.min(available, 5.5)),
      spokenText: text,
      delivery: `CONFIRMED_GOAL_CALL; ${profile.goalCallStyle}; ${highEnergy ? "ecstatic sustained shout" : "clear emphatic finish call"}`,
    });
  }
  return result.sort((a, b) => a.startSeconds - b.startSeconds);
}
