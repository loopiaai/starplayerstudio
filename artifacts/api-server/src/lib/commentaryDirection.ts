import type { CommentarySegment, SportEvent } from "@workspace/db";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { countWords, END_PADDING_SECONDS, LINE_GAP_SECONDS } from "./voiceTiming";

/** One shared creative brief for the first script and its optional pacing revision. */
export function premiumCommentaryDirection(durationSeconds: number): string {
  return [
    "Produce premium, share-worthy LIVE football play-by-play, not a retrospective voiceover or a list of isolated captions.",
    "The product is the commentator and stadium experience: a parent should want to replay and share this highlight.",
    "Follow the actual sequence: distribution, pass, receiving touch, through ball, run, challenge, shot and verified outcome, wherever visible. Connect the meaningful actions instead of skipping the build-up.",
    "Start with the first visible play, normally within the first half-second. Keep the story moving throughout active play; do not reserve silent stretches just for the crowd. The crowd is mixed underneath the speech.",
    "Aim for roughly 70–90% spoken coverage during sustained action, with brief natural breaths. This is creative guidance, not a word quota: never invent action or pad a quiet clip to reach it.",
    "Use compact, connected clauses with momentum, varied football verbs and a rising emotional arc. Match the selected voice's identity; energetic does not mean shouting every ordinary pass.",
    "Do not turn a quick sequence into a string of sub-second speech slots. Choose fewer connected phrases about action already visible, with enough time to perform each phrase naturally. Never combine a later outcome into speech that starts before it happens.",
    "Treat the segments as one connected performance: end one thought so the next continues naturally, maintain the same point of view, and avoid restarting with a fresh introduction on every line.",
    "Use the supplied player and club names naturally in the play or celebration, not as detached labels. Attribute a named action only when the event's visual evidence supports it; otherwise name the highlight without inventing who acted.",
    "For a verified goal, release the tension with a memorable voice-specific celebration at or just after the ball crosses the line. A sustained cry or rhythmic 'Goal! Goal! Goal!' is welcome when it fits that voice and language. Reserve the remaining finish airtime for the celebration and personalisation, not a generic closing summary.",
    "Budget the goal celebration as spoken words plus time for the cry. Prefer the cry, a natural personalised payoff and a concise football reaction over a long paragraph about appearance, walking back or generic praise.",
    "For saves, tackles, assists and skill, make THAT verified contribution the big moment. A shot is not a goal. Never announce an outcome before it happens.",
    "Write performable phrases, generally 3–8 words per short action call, with longer connected phrases only when their window allows. Budget about 2.5–3 spoken words per second; expressive goal cries need extra time.",
    "Use delivery notes that carry the emotional progression: flowing play-by-play, urgent rising anticipation, explosive verified finish, delighted reaction. No artificial long pauses or dead air.",
    `This clip lasts ${durationSeconds.toFixed(2)} seconds. Fit the entire performance inside it. Keep later actions at their actual timestamps; compress wording rather than predicting the future. A 10-second highlight needs a complete short story, not a 30-second script squeezed into it.`,
  ].join("\n");
}

export type ScriptPacing = {
  estimatedSpeechRatio: number;
  longestActiveGapSeconds: number;
  estimatedOverflowCount: number;
  needsRevision: boolean;
};

/**
 * Cheap planning diagnostic, not an audio-quality score. Flags sparse scripts
 * only when the evidence contains a sustained sequence of meaningful actions.
 * Actual audio measurements remain authoritative during voice fitting.
 */
export function reviewScriptPacing(
  segments: CommentarySegment[],
  events: SportEvent[],
  durationSeconds: number,
  language: CommentaryLanguage,
): ScriptPacing {
  const wordsPerSecond = language === "es" || language === "pt-BR" ? 3 : 2.7;
  const actions = events.filter(event => Number.isFinite(event.timestampSeconds) &&
    event.timestampSeconds >= 0 && event.timestampSeconds < durationSeconds &&
    !/^(celebration|reaction)$/i.test(event.kind));
  const ordered = [...segments].sort((a, b) => a.startSeconds - b.startSeconds);
  let spokenSeconds = 0;
  let longestActiveGapSeconds = 0;
  let estimatedOverflowCount = 0;
  let cursor = 0;
  const activeStart = Math.min(...actions.map(event => event.timestampSeconds));
  const activeEnd = Math.min(durationSeconds - END_PADDING_SECONDS,
    Math.max(...actions.map(event => event.timestampSeconds)) + 1.5);
  const recordGap = (start: number, end: number) => {
    longestActiveGapSeconds = Math.max(longestActiveGapSeconds,
      Math.max(0, Math.min(end, activeEnd) - Math.max(start, activeStart)));
  };
  for (const [index, segment] of ordered.entries()) {
    const end = Math.min(durationSeconds - END_PADDING_SECONDS,
      (ordered[index + 1]?.startSeconds ?? durationSeconds) - LINE_GAP_SECONDS);
    const window = Math.max(0, end - segment.startSeconds);
    // A reserved goal window is not six seconds of actual speech. Estimate
    // from its words plus a modest allowance for a written held cry.
    const heldCrySeconds = segment.delivery.startsWith("CONFIRMED_GOAL_CALL") &&
      /go{3,}|جو{3,}/i.test(segment.spokenText) ? 1.4 : 0;
    const estimated = countWords(segment.spokenText) / wordsPerSecond + heldCrySeconds;
    if (estimated > window * 1.18) estimatedOverflowCount++;
    recordGap(cursor, segment.startSeconds);
    const seconds = Math.min(window, estimated);
    spokenSeconds += seconds;
    cursor = segment.startSeconds + seconds;
  }
  recordGap(cursor, durationSeconds);
  const estimatedSpeechRatio = durationSeconds > 0 ? spokenSeconds / durationSeconds : 0;
  return {
    estimatedSpeechRatio,
    longestActiveGapSeconds,
    estimatedOverflowCount,
    needsRevision: actions.length >= 3 && activeEnd - activeStart >= 3 &&
      (estimatedSpeechRatio < 0.6 || longestActiveGapSeconds > 3),
  };
}
