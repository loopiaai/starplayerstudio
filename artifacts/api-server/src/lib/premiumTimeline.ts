/**
 * SEE. After payment, Gemini watches the clip (picture and sound) with what
 * the customer told us, and tells us the story, the star's moment and when
 * things happen. We trust its judgement: one simple brief, no rule stack.
 * The result is one shared timeline used by the writer, the voice placement,
 * the crowd and the final check. It is stored on the job as events so a
 * resumed job uses exactly the same timeline.
 */
import { z } from "zod/v4";
import type { CommentaryFocusMode, SportEvent } from "@workspace/db";

export const momentKinds = [
  "goal", "save", "tackle", "interception", "block", "skill", "dribble", "through_ball",
  "assist", "pass", "cross", "shot", "near_miss", "header", "build_up", "celebration",
] as const;
export type MomentKind = typeof momentKinds[number];

export const storySchema = z.object({
  isFootball: z.boolean().default(true),
  story: z.string().max(3000).default(""),
  /** The commentator's full beat-by-beat telling of the clip, for its broadcast partner. */
  telling: z.string().max(12000).default(""),
  star: z.object({
    found: z.boolean(),
    howRecognised: z.string().max(400).default(""),
    confidence: z.number().min(0).max(1),
  }),
  moments: z.array(z.object({
    atSeconds: z.number().finite().min(0),
    kind: z.enum(momentKinds),
    description: z.string().min(1).max(300),
    starInvolved: z.boolean(),
    importance: z.number().int().min(1).max(3),
    confidence: z.number().min(0).max(1),
  })).max(16).default([]),
});
export type StoryResponse = z.infer<typeof storySchema>;

export type TimelineMoment = {
  id: string;
  atSeconds: number;
  kind: MomentKind;
  description: string;
  starInvolved: boolean;
  importance: number;
  confidence: number;
  /** Must be called, on its moment: every confirmed goal and the star's moment. */
  required: boolean;
};

export type SharedTimeline = {
  story: string;
  /** Gemini's full telling of the play (empty for timelines from before the briefs). */
  telling?: string;
  focusMode: CommentaryFocusMode;
  starName: string | null;
  teamName: string | null;
  /** Below STAR_CONFIDENCE the name is a dedication, never credited with a specific action. */
  starConfidence: number;
  starDescription: string;
  moments: TimelineMoment[];
  goalIds: string[];
  starMomentId: string | null;
};

/** Gemini sure the ball went in: a goal. */
export const GOAL_CONFIRMED = 0.85;
/** Below this, Gemini's "goal" is not a goal. In between: one focused second look. */
export const GOAL_POSSIBLE = 0.5;
export const STAR_CONFIDENCE = 0.6;
/** A star moment this close before a goal is called together with it. */
export const STAR_GOAL_MERGE_SECONDS = 2;

export function seePrompt({
  durationSeconds, focusMode, playerName, teamName, playerRole, playerCue, focusNote,
}: {
  durationSeconds: number;
  focusMode: CommentaryFocusMode;
  playerName: string | null;
  teamName: string | null;
  playerRole: string | null;
  playerCue: string | null;
  focusNote: string | null;
}): string {
  const extras = [
    playerRole && playerRole !== "unspecified" ? `Position: ${playerRole}.` : "",
    playerCue ? `How to spot them: ${JSON.stringify(playerCue)}.` : "",
    focusNote ? `What to highlight: ${JSON.stringify(focusNote)}.` : "",
  ].filter(Boolean).join(" ");
  const star = focusMode === "player" && playerName
    ? `The star is ${JSON.stringify(playerName)}${teamName ? ` of ${JSON.stringify(teamName)}` : ""}. ${extras}`.trim()
    : `The star is the whole team${teamName ? `, ${JSON.stringify(teamName)}` : ""}.${focusNote ? ` What to highlight: ${JSON.stringify(focusNote)}.` : ""}`;
  return [
    `Someone has paid to turn this ${durationSeconds.toFixed(1)}-second football clip into a world-class highlight with TV commentary, because their player or team made a great moment in it.`,
    star,
    "Watch the whole clip with the sound on and tell me:",
    "1. The story of the clip: what happens and what makes it special.",
    "2. The star's moment (a goal, save, tackle, run, skill, through ball or anything else) and exactly when it happens, in seconds. For a goal, that is the instant the ball crosses the line.",
    "3. The other moments worth commenting on, with their time, what happens and who does it.",
    "4. Whether you found the star, how you recognised them, and how sure you are.",
    "Describe each pass and shot exactly as it was played, because the commentator will only know what you write: along the ground or in the air, through the defence or over it, first time or after a touch, which foot or a header when you can see it. If you can't tell, say so rather than guess.",
    "If this is not football at all (a blank, unrelated or unwatchable video), say isFootball false.",
    "Reply in JSON only:",
    `{"isFootball":true,"story":"...","star":{"found":true,"howRecognised":"...","confidence":0.0},"moments":[{"atSeconds":0.0,"kind":"${momentKinds.join("|")}","description":"...","starInvolved":false,"importance":1,"confidence":0.0}]}`,
    "importance: 3 = the star's/decisive moment, 2 = key contribution, 1 = build-up. confidence: how sure you are about that moment.",
  ].join("\n");
}

/** Decide ids, the confirmed goals and the star's moment. Deterministic; used on create and on reload. */
export function finalizeTimeline(base: Omit<SharedTimeline, "goalIds" | "starMomentId">): SharedTimeline {
  const moments = [...base.moments].sort((a, b) => a.atSeconds - b.atSeconds)
    .map((m, i) => ({ ...m, id: `m${i + 1}`, required: false }));
  const goals = moments.filter(m => m.kind === "goal");
  for (const goal of goals) goal.required = true;
  const pick = (candidates: TimelineMoment[]) => [...candidates]
    .sort((a, b) => b.importance - a.importance || b.confidence - a.confidence)[0];
  const playerFocus = base.focusMode === "player" && Boolean(base.starName);
  const climax = playerFocus
    ? pick(moments.filter(m => m.starInvolved && m.kind !== "celebration")) ??
      pick(moments.filter(m => m.kind !== "celebration"))
    : pick(moments.filter(m => m.kind !== "celebration"));
  // The star's moment and a goal moments apart are ONE moment (the shot that
  // goes in, the pass finished first time): a commentator calls them in one
  // breath, so the goal call carries the star's moment. Two separate locked
  // lines a second apart can't both land, whatever the voice.
  const merged = climax && climax.kind !== "goal"
    ? goals.find(g => g.atSeconds - climax.atSeconds >= -1 && g.atSeconds - climax.atSeconds <= STAR_GOAL_MERGE_SECONDS)
    : undefined;
  const star = merged ?? climax;
  if (star) star.required = true;
  return { ...base, moments, goalIds: goals.map(g => g.id), starMomentId: star?.id ?? null };
}

/** Gemini's response becomes the timeline. Unsure goals are flagged for one second look. */
export function buildTimeline({
  response, durationSeconds, focusMode, playerName, teamName,
}: {
  response: StoryResponse;
  durationSeconds: number;
  focusMode: CommentaryFocusMode;
  playerName: string | null;
  teamName: string | null;
}): { timeline: SharedTimeline; unsureGoalTimes: number[] } {
  const inClip = (t: number) => Number.isFinite(t) && t >= 0 && t < durationSeconds - 0.2;
  const unsureGoalTimes: number[] = [];
  const moments = response.moments.filter(m => inClip(m.atSeconds)).map(m => {
    if (m.kind !== "goal") return { ...m, id: "", required: false };
    if (m.confidence >= GOAL_CONFIRMED) return { ...m, id: "", required: false };
    if (m.confidence >= GOAL_POSSIBLE) unsureGoalTimes.push(m.atSeconds);
    // Until confirmed, it is the shot it certainly was.
    return { ...m, kind: "shot" as MomentKind, id: "", required: false };
  });
  // One goal per two seconds.
  const deduped = moments.filter((m, i) => !(m.kind === "goal" && moments.some((o, j) =>
    j < i && o.kind === "goal" && Math.abs(o.atSeconds - m.atSeconds) < 2)));
  return {
    timeline: finalizeTimeline({
      story: response.story, ...(response.telling ? { telling: response.telling } : {}), focusMode, starName: playerName, teamName,
      starConfidence: response.star.found ? response.star.confidence : 0,
      starDescription: response.star.howRecognised, moments: deduped,
    }),
    unsureGoalTimes,
  };
}

export function goalCheckPrompt(atSeconds: number): string {
  return [
    `Look closely at this football clip around ${atSeconds.toFixed(1)} seconds.`,
    "Does the ball cross the goal line into the goal?",
    "Reply in JSON only: {\"goal\":true,\"atSeconds\":0.0,\"confidence\":0.0}",
  ].join("\n");
}
export const goalCheckSchema = z.object({
  goal: z.boolean(),
  atSeconds: z.number().finite().min(0),
  confidence: z.number().min(0).max(1),
});

/** A second look that confirms the goal turns the shot back into a goal. Anything else: no goal is announced. */
export function applyGoalCheck(
  timeline: SharedTimeline, atSeconds: number, verdict: z.infer<typeof goalCheckSchema> | null,
): SharedTimeline {
  if (!verdict?.goal || verdict.confidence < 0.7) return timeline;
  const shot = timeline.moments.find(m => m.kind === "shot" && Math.abs(m.atSeconds - atSeconds) < 0.05);
  if (!shot) return timeline;
  shot.kind = "goal";
  if (Math.abs(verdict.atSeconds - atSeconds) <= 1.5) shot.atSeconds = verdict.atSeconds;
  shot.confidence = Math.max(shot.confidence, verdict.confidence);
  return finalizeTimeline(timeline);
}

// ---- Stored on the job (as events) so every stage and every resume uses the same timeline.

export function timelineToEvents(timeline: SharedTimeline): SportEvent[] {
  return [
    { kind: "story", timestampSeconds: 0, description: timeline.story, confidence: 1 },
    ...(timeline.telling ? [{ kind: "telling", timestampSeconds: 0, description: timeline.telling, confidence: 1 }] : []),
    { kind: "star", timestampSeconds: 0, description: timeline.starDescription, confidence: timeline.starConfidence },
    ...timeline.moments.map(m => ({
      kind: m.kind, timestampSeconds: m.atSeconds, description: m.description, confidence: m.confidence,
      actorRole: m.starInvolved ? "featured" as const : "other" as const,
      attributionConfidence: m.importance / 3,
    })),
  ];
}

export function timelineFromEvents(events: SportEvent[], input: {
  focusMode: CommentaryFocusMode; playerName: string | null; teamName: string | null;
}): SharedTimeline | null {
  const story = events.find(e => e.kind === "story");
  const star = events.find(e => e.kind === "star");
  if (!story || !star) return null;
  const moments = events.filter(e => (momentKinds as readonly string[]).includes(e.kind)).map(e => ({
    id: "", required: false, atSeconds: e.timestampSeconds, kind: e.kind as MomentKind,
    description: e.description, confidence: e.confidence, starInvolved: e.actorRole === "featured",
    importance: Math.round((e.attributionConfidence ?? 1 / 3) * 3),
  }));
  const telling = events.find(e => e.kind === "telling")?.description;
  return finalizeTimeline({
    story: story.description, ...(telling ? { telling } : {}), focusMode: input.focusMode,
    starName: input.playerName, teamName: input.teamName,
    starConfidence: star.confidence, starDescription: star.description, moments,
  });
}

/** Confirmed goal times, for the crowd roar. */
export function confirmedGoalTimes(timeline: SharedTimeline): number[] {
  return timeline.goalIds.map(id => timeline.moments.find(m => m.id === id)!.atSeconds);
}
