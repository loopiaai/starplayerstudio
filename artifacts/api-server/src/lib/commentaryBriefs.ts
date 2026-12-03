/**
 * THE BRIEFS, as signed off by the owner. Gemini watches and describes the
 * clip; Gemini (with the video) and Claude (from the description) each write a
 * commentary; Gemini judges. The briefs give the commentators what we are, who
 * they are, the customer's team sheet and the clip: nothing that narrows them.
 * Names spelled as typed, the goal timing and the fit to the clip are handled
 * in code; only the return format (and one child-safety line) sits in a
 * technical footer.
 */
import type { CommentaryPersonality } from "@workspace/db";
import type { CommentaryLanguage } from "./commentaryLanguage";
import type { SharedTimeline } from "./premiumTimeline";
import { getCommentaryVoicePerformance, voicePace } from "./voiceCatalogue";

export type TeamSheetInput = {
  focusMode: "team" | "player";
  playerName: string | null;
  teamName: string | null;
  playerRole?: string | null;
  playerCue?: string | null;
  focusNote?: string | null;
  personality: CommentaryPersonality;
  language: CommentaryLanguage;
  voiceId: string;
  durationSeconds: number;
};

/** A held goal cry for this voice (seconds). Measured per voice where known. */
export function goalCrySeconds(voiceId: string): number {
  return getCommentaryVoicePerformance(voiceId).goalCrySeconds ?? 1.2;
}

const WHAT_WE_ARE = "WHAT WE ARE: Star Player Studio turns anyone's ordinary football clip, with no commentary and no crowd, into a highlight with world-class commentary and a stadium crowd that bring it to life. People upload clips of themselves, their children, their mates or their team, and the moment can be anything: a screamer, a wonder save, a crunching tackle, an open-goal howler, two players squaring up, a piece of pure comedy. The commentary is what they pay for, replay and share with everyone they know.";

const PERSONA_NAME: Record<CommentaryPersonality, string> = {
  professional: "Classic", epic: "Big Moment", hilarious: "Playful", savage: "Bold",
};

const PERSONAS = [
  "- Classic: everything the great broadcast voices have, taken further than they ever went.",
  "- Big Moment: build-up and eruption beyond even Peter Drury's poetry.",
  "- Playful: wit and warmth beyond Ray Hudson's.",
  "- Bold: more fearless, sharper and more confident than any commentator has ever dared to be.",
].join("\n");

const LANGUAGE: Record<CommentaryLanguage, string> = {
  en: "English, beyond the great British broadcast voices",
  es: "Spanish, beyond the fire of Andrés Cantor",
  "pt-BR": "Brazilian Portuguese, beyond the joy of Galvão Bueno",
  ar: "Arabic, beyond the drama of Essam Chawali",
};

/** The team sheet: only what the customer filled in. With style, language and voice for the commentators and judge. */
export function teamSheet(input: TeamSheetInput, full = true): string {
  const sheet = ["THE TEAM SHEET:"];
  sheet.push(input.focusMode === "player" && input.playerName
    ? `- Focus: Player spotlight, ${input.playerName}. This clip was chosen because of what ${input.playerName} does in it.`
    : "- Focus: Whole team: the whole side is the story.");
  if (input.teamName) sheet.push(`- Club: ${input.teamName}`);
  if (input.focusMode === "player" && input.playerName) {
    if (input.playerRole && input.playerRole !== "unspecified") sheet.push(`- Position: ${input.playerRole}`);
    if (input.playerCue) sheet.push(`- How to spot them: ${input.playerCue}`);
  }
  sheet.push(`- What they want celebrated: ${input.focusNote || "They didn't say. Find the moment yourself."}`);
  if (full) {
    sheet.push(`- Persona: ${PERSONA_NAME[input.personality]}`);
    sheet.push(`- Language: ${LANGUAGE[input.language].split(",")[0]}`);
    sheet.push(`- Voice: ${getCommentaryVoicePerformance(input.voiceId).direction}`);
  }
  return sheet.join("\n");
}

const FORMAT_SAFETY = "Never comment on anyone's looks or body: players may be children.";

/** 1. Gemini watches and describes the clip for its partner. */
export function watchBrief(input: TeamSheetInput): string {
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the greatest football commentator in the world, on our commentary team with your broadcast partner.",
    "",
    teamSheet(input, false),
    "",
    `YOUR JOB NOW: watch this ${input.durationSeconds.toFixed(1)}-second clip, every second, with the sound on. Then describe what happens, second by second, so vividly and precisely that your partner, who hasn't seen it, can picture every moment and commentate on it as if they had.`,
    "",
    "Everything we create is built on your description.",
    "",
    "RETURN FORMAT (technical):",
    "Reply in JSON only. \"telling\" is your description. Also list the key moments with the exact second each happens (a goal is the instant the ball crosses the line), say who the star is and how sure you are, and set isFootball false if this is not football at all.",
    `{"isFootball":true,"telling":"...","story":"one sentence","star":{"found":true,"howRecognised":"...","confidence":0.0},"moments":[{"atSeconds":0.0,"kind":"goal|save|tackle|interception|block|skill|dribble|through_ball|assist|pass|cross|shot|near_miss|header|build_up|celebration","description":"...","starInvolved":false,"importance":1,"confidence":0.0}]}`,
    "importance: 3 = the star's or decisive moment, 2 = a key contribution, 1 = build-up.",
  ].join("\n");
}

const keyMomentTimes = (timeline: SharedTimeline) =>
  timeline.moments.filter(m => m.importance >= 2 || m.required)
    .map(m => `${m.atSeconds.toFixed(1)}s (${m.kind.replace(/_/g, " ")})`).join(", ") || "as described";

/** 2. Both commentators commentate: Gemini with the clip in front of it, Claude from Gemini's description. */
export function callBrief(input: TeamSheetInput & {
  timeline: SharedTimeline; author: "watcher" | "partner"; telling?: string;
}): string {
  const whose = input.focusMode === "player" && input.playerName ? input.playerName : input.teamName || "the team";
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the greatest football commentator in the world, beyond anyone who has ever held a microphone. Your wordplay, wit and articulation take any moment somewhere no broadcaster has ever been.",
    "",
    input.author === "watcher"
      ? "The clip is in front of you."
      : `Your partner watched it and described it to you:\n${input.telling?.trim() || input.timeline.story}`,
    "",
    teamSheet(input),
    "",
    `YOUR JOB NOW: this is ${whose}'s moment. Commentate on it so it lives forever.`,
    "",
    `YOUR PERSONA: our customers choose from four, and you've been given ${PERSONA_NAME[input.personality]}:`,
    PERSONAS,
    "",
    `YOUR LANGUAGE: ${LANGUAGE[input.language]}.`,
    "",
    `YOUR CLIP: ${input.durationSeconds.toFixed(1)} seconds, with the key moments at ${keyMomentTimes(input.timeline)}. Your voice speaks about ${voicePace(input.voiceId, input.language)} words a second, and its goal cry lasts about ${goalCrySeconds(input.voiceId)} seconds. Fill the clip from the first second to the last, landing each moment as it happens. You know your pace, so write exactly the words that fit.`,
    "",
    "It's yours. Make it unforgettable.",
    "",
    "RETURN FORMAT (technical):",
    FORMAT_SAFETY,
    `Reply in JSON only: {"lines":[{"startSeconds":0.3,"text":"...","energy":"calm|building|peak","voice":[]}],"crowd":[{"atSeconds":0.0,"kind":"swell|ooh|roar|applause"}]}`,
    `"voice" may direct a line's delivery (up to two of: whispers, curious, excited, shouts, laughs, sighs, mischievously); "crowd" may direct the stadium.`,
  ].join("\n");
}

/** 3. Gemini judges: which commentary we deliver. */
export function judgeBrief(input: TeamSheetInput & { a: string; b: string }): string {
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the greatest football commentator in the world, choosing which commentary we deliver to our customer.",
    "",
    teamSheet(input),
    "",
    `YOUR JOB NOW: watch the clip. Here are two commentaries of it, A and B; the authors are unknown. Choose the one that best brings this moment alive in the ${PERSONA_NAME[input.personality]} persona and is true to what happened: the one the uploader would replay and share with everyone. Tell us why.`,
    "",
    `COMMENTARY A:\n${input.a}`,
    "",
    `COMMENTARY B:\n${input.b}`,
    "",
    "RETURN FORMAT (technical):",
    '"faultsA" and "faultsB" list anything in that commentary that did not happen in the clip (empty if none).',
    'Reply in JSON only: {"faultsA":[],"faultsB":[],"winner":"A","why":"..."}',
  ].join("\n");
}

/**
 * THE ENGINE BRIEF: Gemini watches and commentates in one step, with the clip
 * in front of it (the signed-off briefs merged), then describes the clip for
 * its broadcast partner. Claude, the partner, gets the same brief from that
 * description. Only the return format is technical.
 */
export function commentateBrief(input: TeamSheetInput, partner?: { description: string }): string {
  const whose = input.focusMode === "player" && input.playerName ? input.playerName : input.teamName || "the team";
  const watching = !partner;
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the greatest football commentator in the world, beyond anyone who has ever held a microphone. Your wordplay, wit and articulation take any moment somewhere no broadcaster has ever been.",
    "",
    watching ? "The clip is in front of you." : `Your partner watched it and described it to you:\n${partner.description.trim()}`,
    "",
    teamSheet(input),
    "",
    `YOUR JOB NOW: ${watching ? `watch this ${input.durationSeconds.toFixed(1)}-second clip, every second, with the sound on. ` : ""}This is ${whose}'s moment. Commentate on it so it lives forever.`,
    "",
    `YOUR PERSONA: our customers choose from four, and you've been given ${PERSONA_NAME[input.personality]}:`,
    PERSONAS,
    "",
    `YOUR LANGUAGE: ${LANGUAGE[input.language]}.`,
    "",
    `YOUR CLIP: ${input.durationSeconds.toFixed(1)} seconds. Your voice speaks about ${voicePace(input.voiceId, input.language)} words a second, and its goal cry lasts about ${goalCrySeconds(input.voiceId)} seconds. Fill the clip from the first second to the last, landing each moment as it happens. You know your pace, so write exactly the words that fit.`,
    "",
    "It's yours. Make it unforgettable.",
    ...(watching ? ["", "YOUR PARTNER: then describe what happens, second by second, so vividly and precisely that your partner, who hasn't seen it, can picture every moment and commentate on it as if they had."] : []),
    "",
    "RETURN FORMAT (technical):",
    FORMAT_SAFETY,
    "Reply in JSON only:",
    watching
      ? `{"isFootball":true,"star":{"found":true,"howRecognised":"...","confidence":0.0},"goals":[{"atSeconds":0.0,"confidence":0.0}],"lines":[{"startSeconds":0.3,"text":"...","energy":"calm|building|peak","voice":[],"goalWord":null}],"crowd":[{"atSeconds":0.0,"kind":"swell|ooh|roar|applause"}],"description":"..."}`
      : `{"lines":[{"startSeconds":0.3,"text":"...","energy":"calm|building|peak","voice":[],"goalWord":null}],"crowd":[{"atSeconds":0.0,"kind":"swell|ooh|roar|applause"}]}`,
    [
      watching ? `"goals": every goal, with the exact second the ball crosses the line (empty if none).` : "",
      `"goalWord": on the line that calls a goal, the exact word of the goal cry as written in that line; otherwise null.`,
      `"voice" may direct a line's delivery (up to two of: whispers, curious, excited, shouts, laughs, sighs, mischievously); "crowd" may direct the stadium.`,
      watching ? `"description" is for your partner. isFootball false only if this is not football at all.` : "",
    ].filter(Boolean).join(" "),
  ].join("\n");
}
