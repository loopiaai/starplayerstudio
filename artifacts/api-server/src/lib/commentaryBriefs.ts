/**
 * THE BRIEFS, as signed off by the owner. Gemini watches the clip with the
 * best eyes in football and writes it down like a scout (plain, exact, no
 * persona), naming the moment the clip exists for, then looks closer at
 * that moment, every frame, and verifies it; then Gemini commentates
 * with the clip, its own notes and that moment in front of it. The briefs give
 * direction, not rules. (callBrief/judgeBrief serve the old flow.)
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

/** The moment the clip exists for, as the watcher named it. */
export type KeyMoment = { atSeconds: number; what: string };

/** 1. WATCHING: the best eyes in football, writing it down like a scout. No persona, no colour. */
export function watchBrief(input: TeamSheetInput): string {
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the best eyes in football. You see exactly what a touch is and exactly where the ball goes, and you write it down the way a scout does: plain, exact, in order. No commentary and no colour yet: the commentator comes next, and everything they say is built on what you write here. The adjectives are theirs; the facts are yours.",
    "",
    teamSheet(input, false),
    "",
    `YOUR JOB NOW: watch this ${input.durationSeconds.toFixed(1)}-second clip, every second, from the very first frame to the last, with the sound on. Write down what happens, as it happens, with the second it happens.`,
    "",
    "Follow the ball first: where it is and where it goes, on every touch, from the first kick of the clip to the last. Then who touches it (the team sheet tells you who to look for) and what they do with it, named exactly. Look at the feet and the body before you name a touch: a Rabona, a nutmeg, a chip, a volley, a backheel, a step-over, a slide tackle, a diving save are all different things, and the difference is the whole point. Look at where the ball ends up before you name an outcome: driven low, curled, lofted, deflected, off the woodwork, saved, wide, in the net. The player in front of the goal with nobody behind them is the keeper, whatever the kit looks like from here.",
    "",
    "Only the football: the ball, the players, the goal. Not the weather, the pitch, the stands or anything drawn on the screen. Captions, text and buttons, and a loop back to the start, are part of the recording, not the play.",
    "",
    "Where you can't see, write [unclear] and move on. A gap is fine. A guess is not, because everything we create is built on your notes.",
    "",
    "Then name the moment this clip exists for: the one thing in it the uploader wants the world to see, and the exact second it happens.",
    "",
    "RETURN FORMAT (technical):",
    "Reply in JSON only. \"telling\" is your notes; \"theMoment\" is the moment the clip exists for. Also list the key moments with the exact second each happens (a goal is the instant the ball crosses the line), say who the star is and how sure you are, and set isFootball false if this is not football at all.",
    `{"isFootball":true,"telling":"...","story":"one sentence","theMoment":{"atSeconds":0.0,"what":"..."},"star":{"found":true,"howRecognised":"...","confidence":0.0},"moments":[{"atSeconds":0.0,"kind":"goal|save|tackle|interception|block|skill|dribble|through_ball|assist|pass|cross|shot|near_miss|header|build_up|celebration","description":"...","starInvolved":false,"importance":1,"confidence":0.0}]}`,
    "importance: 3 = the star's or decisive moment, 2 = a key contribution, 1 = build-up.",
  ].join("\n");
}

/** 1b. THE MOMENT, VERIFIED: the same eyes on the seconds around the moment, every frame, following the ball to where it ends up. */
export function verifyMomentBrief(input: TeamSheetInput & { moment: KeyMoment; from: number; to: number }): string {
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the best eyes in football, looking closer at the moment.",
    "",
    teamSheet(input, false),
    "",
    `You watched the whole ${input.durationSeconds.toFixed(1)}-second clip and named the moment it exists for: at ${input.moment.atSeconds.toFixed(1)} seconds, ${input.moment.what}`,
    "",
    `Here are seconds ${input.from.toFixed(1)} to ${input.to.toFixed(1)} of that clip, every frame, in full detail. This is the closer look, and it decides. Watch the feet, the body and the ball through the touch, and name the touch exactly, by its name if it has one. Then follow the ball to where it ends up and say exactly what happened: in the net, saved, off the post or bar, wide, blocked, kept out, won, lost, whatever it truly is. A ball that hits the post can still go in; a ball the keeper touches can still cross the line: follow it all the way. If this shows the moment differently from how you first saw it, say what it really was. Where even this close you can't tell, write [unclear].`,
    "",
    "RETURN FORMAT (technical):",
    "Reply in JSON only. \"touch\" is one plain sentence naming the touch; \"outcome\" is one plain sentence saying where the ball ended up and what that made the moment; \"goal\" is whether the ball crossed the line into the goal in this window, \"goalAtSeconds\" the exact second it did (in the whole clip's time), and \"confidence\" how sure you are of the outcome.",
    `{"touch":"...","outcome":"...","goal":false,"goalAtSeconds":null,"confidence":0.0}`,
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
    `"voice": up to two short words directing how the line is delivered, not what is said (for example whispers, gasps, shouts, breathless, laughs); "crowd" may direct the stadium, and a "roar" on a moment that isn't a goal is a short cheer.`,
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
 * THE COMMENTARY BRIEF: Gemini commentates with the clip, its own notes and
 * the moment the clip exists for in front of it. Only the return format is
 * technical.
 */
export function commentateBrief(input: TeamSheetInput & { notes: string; moment?: KeyMoment | null }): string {
  const whose = input.focusMode === "player" && input.playerName ? input.playerName : input.teamName || "the team";
  return [
    WHAT_WE_ARE,
    "",
    "WHO YOU ARE: the greatest football commentator in the world, beyond anyone who has ever held a microphone. Your wordplay, wit and articulation take any moment somewhere no broadcaster has ever been.",
    "",
    "The clip is in front of you, and here is what you noted as you watched it, second by second:",
    input.notes.trim(),
    ...(input.moment ? ["", `THE MOMENT this clip exists for, from your notes: at ${input.moment.atSeconds.toFixed(1)} seconds, ${input.moment.what}`] : []),
    "",
    teamSheet(input),
    "",
    `YOUR JOB NOW: this is ${whose}'s moment. Commentate on it so it lives forever.`,
    "",
    "A great commentary has a shape. It is already talking as the clip opens. It builds as the play builds. It explodes on the moment this clip exists for, and in that moment it calls exactly what happened, as your notes have it, in the words a football person would use for it: the emotion comes from naming the thing, not from the adjective. Then it gives them the line they will quote to everyone they know. Your notes are your eyes: what they saw, you call; what they marked [unclear], you leave alone.",
    "",
    `YOUR PERSONA: our customers choose from four, and you've been given ${PERSONA_NAME[input.personality]}:`,
    PERSONAS,
    "",
    `YOUR LANGUAGE: ${LANGUAGE[input.language]}.`,
    "",
    `YOUR CLIP: ${input.durationSeconds.toFixed(1)} seconds. Your voice speaks about ${voicePace(input.voiceId, input.language)} words a second, and its goal cry lasts about ${goalCrySeconds(input.voiceId)} seconds. Fill the clip from the first second to the last, landing each moment as it happens. You know your pace, so write exactly the words that fit.`,
    "",
    "It's yours. Make it unforgettable.",
    "",
    "RETURN FORMAT (technical):",
    FORMAT_SAFETY,
    "Reply in JSON only:",
    `{"goals":[{"atSeconds":0.0,"confidence":0.0}],"lines":[{"startSeconds":0.3,"text":"...","energy":"calm|building|peak","voice":[],"goalWord":null}],"crowd":[{"atSeconds":0.0,"kind":"swell|ooh|roar|applause"}]}`,
    `"goals": every goal, with the exact second the ball crosses the line (empty if none). "goalWord": on the line that calls a goal, the exact word of the goal cry as written in that line; otherwise null. "voice": up to two short words directing how the line is delivered, not what is said (for example whispers, gasps, shouts, breathless, laughs); "crowd" may direct the stadium, and a "roar" on a moment that isn't a goal is a short cheer.`,
  ].join("\n");
}
