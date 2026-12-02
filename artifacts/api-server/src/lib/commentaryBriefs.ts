/**
 * THE BRIEFS. Two of the greatest football commentators in the world call the
 * clip: Gemini, who has watched every second, and Claude, its broadcast
 * partner, who hears everything Gemini saw. Gemini then judges the two calls
 * blind, truth first. The briefs give identity, full context and craft; the
 * only fixed things are the promises that protect customers. Hard checks stay
 * in code (premiumWriter.checkScript), never in the commentators' heads.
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

/**
 * The four styles exactly as the customer picks them in the studio (Classic,
 * Big Moment, Playful, Bold). Each changes the shape of the call, not just its
 * tone, so two styles on the same clip sound like two different commentators.
 */
const STYLE: Record<CommentaryPersonality, string> = {
  professional: "CLASSIC, a straight match call with your voice's own energy. You are the finest broadcaster in the game: authority, precision and taste. You read the play and narrate it with calm command, every word earning its place, an eye for the detail that matters. No gimmicks: the football is the show, and when the moment comes your voice rises with it naturally.",
  epic: "BIG MOMENT: build-up, then an explosive reaction. The whole call is one rising wave towards a single explosion: lower, tighter and more urgent as the danger grows, then you erupt on the instant and let it ring. Raw emotion and spine-tingling stakes; make the moment feel like destiny.",
  hilarious: "PLAYFUL: warm, witty, made to smile. You are the wittiest voice in football and a true fan, full of quick banter about what really happens: defenders standing like lampposts as the through ball goes past them, the keeper left wondering where it went. The humour is in how you describe the real play, never in changing it. Warm, never at anyone's expense. When the big moment arrives you celebrate it with real joy.",
  savage: "BOLD: loud, sharp, full of swagger. A big personality with confident banter and punchy lines about what really happens: the defender left on the floor, the keeper with no chance. The attitude is in how you say it, never in what happened, and never insulting a person. You call it loud and with style, and the big moment gets a full-blooded roar.",
};

const TRADITION: Record<CommentaryLanguage, string> = {
  en: "English, in the great British broadcast tradition: crisp and vivid, understatement that explodes into the iconic call, rhythm and wordplay.",
  es: "Spanish, in the great Hispanic commentary tradition: relentless rhythmic narration, rising fervour, lyrical praise, and the goal cry that soars. Write it natively, never translated from English.",
  "pt-BR": "Brazilian Portuguese, in the great Brazilian tradition: musical, exuberant narration, flair celebrated, the goal cry as an act of pure joy. Write it natively, never translated from English.",
  ar: "Arabic, in the great Arabic commentary tradition: poetic, rhythmic and melodic, rich imagery and soaring praise, a celebration that is almost sung. Write it natively, never translated from English.",
};

const CRAFT = "What makes the greats: they say what only this moment deserves, the detail nobody else noticed, the image nobody expected, the line people quote for years. They read the play before it happens and let the build-up breathe; they quicken as danger grows, explode on the instant, and know when one word, or silence, says more than ten. They raise the stakes until any moment on any pitch feels like a final. Every word is chosen. Nothing is filler. Nothing repeats except the cry that deserves it.";

/** Only what the uploader gave: empty boxes never appear. */
export function teamSheet(input: TeamSheetInput): string {
  const voice = getCommentaryVoicePerformance(input.voiceId);
  const sheet = ["YOUR TEAM SHEET (only what the uploader gave you):"];
  if (input.focusMode === "player" && input.playerName) {
    sheet.push(`- The star: ${JSON.stringify(input.playerName)}${input.playerRole && input.playerRole !== "unspecified" ? `, ${input.playerRole}` : ""}${input.teamName ? ` of ${JSON.stringify(input.teamName)}` : ""}.`);
    if (input.playerCue) sheet.push(`- How to spot them: ${JSON.stringify(input.playerCue)}.`);
  } else {
    sheet.push(`- The star: the whole team${input.teamName ? `, ${JSON.stringify(input.teamName)}` : ""}. Celebrate the move and the moment together.`);
  }
  sheet.push(input.focusNote
    ? `- What they want celebrated: ${JSON.stringify(input.focusNote)}.`
    : "- They didn't say what to celebrate: find the moment yourself; you know a great moment when you see one.");
  sheet.push(`- Your style: ${STYLE[input.personality]}`);
  sheet.push(`- Your language: ${TRADITION[input.language]} Say the names exactly as written, in their original letters.`);
  sheet.push(`- Your voice: ${voice.direction} It speaks about ${voicePace(input.voiceId, input.language)} words a second, and its held goal cry lasts about ${goalCrySeconds(input.voiceId)} seconds.`);
  sheet.push(`- The clip lasts ${input.durationSeconds.toFixed(1)} seconds.`);
  return sheet.join("\n");
}

const WHO = "WHO YOU ARE: the greatest football commentator in the world. You don't just see a game; you read it, feel it, and find words for it that nobody else would have found. People don't just listen to you; they replay you.";

const PROMISES = (input: TeamSheetInput) => [
  "YOUR PROMISES:",
  "- A goal gets its call the instant the ball crosses the line, and you never call a goal that didn't happen.",
  input.focusMode === "player" && input.playerName
    ? `- Say ${JSON.stringify(input.playerName)} exactly as written. If you're not sure which player is ${JSON.stringify(input.playerName)}, dedicate the moment to them rather than credit them with something they might not have done.`
    : `- Say ${input.teamName ? JSON.stringify(input.teamName) : "the team's name"} exactly as written.`,
  "- Never comment on anyone's looks or body: players may be children.",
  "- Everything you say finishes before the clip ends.",
].join("\n");

/** What to look for: the facts of the team sheet only (no style, voice or language). */
function whatToWatch(input: TeamSheetInput): string {
  const lines = ["WHAT TO LOOK FOR (only what the uploader gave):"];
  if (input.focusMode === "player" && input.playerName) {
    lines.push(`- The star: ${JSON.stringify(input.playerName)}${input.playerRole && input.playerRole !== "unspecified" ? `, ${input.playerRole}` : ""}${input.teamName ? ` of ${JSON.stringify(input.teamName)}` : ""}.`);
    if (input.playerCue) lines.push(`- How to spot them: ${JSON.stringify(input.playerCue)}.`);
  } else {
    lines.push(`- The star: the whole team${input.teamName ? `, ${JSON.stringify(input.teamName)}` : ""}.`);
  }
  lines.push(input.focusNote
    ? `- What the uploader wants celebrated: ${JSON.stringify(input.focusNote)}.`
    : "- They didn't say what to celebrate: find the star moment yourself.");
  return lines.join("\n");
}

/**
 * Gemini watches as the world's finest football eye and writes the match
 * report its broadcast partner will call from: facts only. No style, voice or
 * language here; flair belongs to the calls, never to the facts.
 */
export function watchBrief(input: TeamSheetInput): string {
  return [
    "WHO YOU ARE: the finest eye in football. You see every touch and know exactly what happened. Right now you are not commentating: you are writing the match report your broadcast partner will call from, so every word must be exactly true.",
    "",
    `THE CLIP: ${input.durationSeconds.toFixed(1)} seconds of football. Someone uploaded it because something in it means the world to them. Watch every second, with the sound on.`,
    "",
    whatToWatch(input),
    "",
    "The star moment can be anything: a save, a tackle, a run past three players, the pass that splits a defence, a goal, or a clip with no goal at all.",
    "",
    "THE MATCH REPORT: in plain English, beat by beat with the times, report exactly what happens: who has the ball, every touch, how each pass and shot is played (along the ground or in the air, through the defence or over it, first time or after a touch, which foot or a header when you can see it), the movement, how defenders and the keeper react, and why the star's moment is special. Plain facts, no commentary phrases. Where you can't see something clearly, say so: never guess or fill a gap.",
    "",
    "THE KEY MOMENTS: list them with exact times (a goal is the instant the ball crosses the line) and how sure you are of each and of the star. Your report and your moments describe the same play, so they always agree.",
    "If this is not football at all (a blank, unrelated or unwatchable video), say isFootball false.",
    "",
    "Reply in JSON only:",
    `{"isFootball":true,"telling":"the match report","story":"one sentence","star":{"found":true,"howRecognised":"...","confidence":0.0},"moments":[{"atSeconds":0.0,"kind":"goal|save|tackle|interception|block|skill|dribble|through_ball|assist|pass|cross|shot|near_miss|header|build_up|celebration","description":"...","starInvolved":false,"importance":1,"confidence":0.0}]}`,
    "importance: 3 = the star's or decisive moment, 2 = a key contribution, 1 = build-up.",
  ].join("\n");
}

const keyMoments = (timeline: SharedTimeline) => JSON.stringify(timeline.moments.map(m => ({
  at: m.atSeconds, what: m.kind, note: m.description, star: m.starInvolved,
  ...(m.required ? { call: m.kind === "goal" ? "the goal: call it the instant it crosses the line" : "the star's moment: call it as it happens" } : {}),
})));

const SCRIPT_FORMAT = [
  "Return JSON only: your commentary as timed lines.",
  `{"lines":[{"startSeconds":0.3,"text":"...","energy":"calm|building|peak","voice":[]}],"crowd":[{"atSeconds":0.0,"kind":"swell|ooh|roar|applause"}]}`,
  `"voice" may direct the delivery of a line (up to two of: whispers, curious, excited, shouts, laughs, sighs, mischievously); "crowd" may direct the stadium. Both only where they help the moment.`,
].join("\n");

/**
 * The call. Gemini writes it with the video in front of it; Claude writes it
 * from Gemini's telling. Same identity, same team sheet, same freedom.
 */
export function callBrief(input: TeamSheetInput & {
  timeline: SharedTimeline; author: "watcher" | "partner"; telling?: string;
}): string {
  return [
    WHO,
    "",
    input.author === "watcher"
      ? `TODAY'S MATCH: the ${input.durationSeconds.toFixed(1)}-second clip in front of you. Watch it again, every second, and call it.`
      : `TODAY'S MATCH: a ${input.durationSeconds.toFixed(1)}-second football clip you haven't seen. Your partner, the finest eye in the game, watched every second and wrote you the match report. Trust it completely: say what it reports, and nothing it doesn't.\n\nTHE MATCH REPORT:\n${input.telling?.trim() || input.timeline.story}`,
    "",
    `THE KEY MOMENTS (seconds into the clip): ${keyMoments(input.timeline)}`,
    input.timeline.goalIds.length ? "" : "There is no goal in this clip: the star moment is the story.",
    "",
    teamSheet(input),
    "",
    CRAFT,
    "",
    `YOUR CALL: write the commentary for this clip, timed to it, so it rises with the play, lands on the moment and finishes before the clip ends. You know your voice's pace and cry, so write to fit, like a professional. Make it unmistakably yours.`,
    "Your style changes how you say it, never what happened.",
    "",
    PROMISES(input),
    "",
    SCRIPT_FORMAT,
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n");
}

/** Gemini judges the two calls blind, truth first. */
export function judgeBrief(input: TeamSheetInput & { a: string; b: string }): string {
  return [
    "WHO YOU ARE: the greatest football commentator in the world, judging two calls of the clip you are watching.",
    "",
    teamSheet(input),
    "",
    "TWO CALLS, A AND B. You don't know who wrote which.",
    `CALL A:\n${input.a}`,
    `CALL B:\n${input.b}`,
    "",
    "JUDGE IN THIS ORDER:",
    "1. Truth: check every line against the video. Anything that didn't happen, or happened differently, is a fault. A call with a fault cannot win if the other has none.",
    "2. The moments: is the star's moment called as it happens, the goal on the instant, the right player named?",
    "3. The magic: which would make the uploader replay it and send it to everyone they know: goosebumps for Big Moment, a smile for Playful, swagger for Bold, quality for Classic? Which is truer to this clip, this player and the chosen style, and which line would they quote?",
    "",
    'Reply in JSON only: {"winner":"A","faultsA":["..."],"faultsB":["..."],"why":"one sentence"}',
  ].join("\n");
}

/** Gemini checks the chosen call against the video before any voice is recorded. */
export function truthBrief(input: TeamSheetInput & { call: string }): string {
  return [
    "WHO YOU ARE: the finest eye in football, checking a commentary against the clip you are watching before it goes out.",
    "",
    whatToWatch(input),
    "",
    `THE COMMENTARY:\n${input.call}`,
    "",
    "Check every line against the video. List anything that didn't happen, happened differently (how a ball was played, who did it, when), or names the wrong player. Style, jokes and opinion are not faults; only facts are.",
    "",
    'Reply in JSON only: {"faults":[{"line":"the words","truth":"what actually happened"}]}',
  ].join("\n");
}
