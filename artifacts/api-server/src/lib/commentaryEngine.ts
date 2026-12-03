/**
 * THE COMMENTARY ENGINE. Simple by design:
 *   1. Gemini watches the clip and commentates on it in one step (the
 *      signed-off brief), marking its goals, the star and its goal cry, and
 *      describing the clip for its partner.
 *   2. Optionally, Claude writes a second commentary from that description and
 *      Gemini picks the better one. Never blocking: any failure keeps Gemini's.
 *   3. Only the goal call is locked to its moment. Everything else flows.
 * The code adjusts and guides; it never rejects a commentary over a
 * technicality. Replies are read leniently: bad pieces are tidied or dropped,
 * never allowed to fail a clip.
 */
import type { CommentaryPersonality, CommentarySegment, SportEvent } from "@workspace/db";
import { z } from "zod/v4";
import { commentateBrief, judgeBrief, watchBrief, type TeamSheetInput } from "./commentaryBriefs";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { goalCry } from "./goalPerformance";
import { logger } from "./logger";
import { goalCheckPrompt, goalCheckSchema } from "./premiumTimeline";
import { knownVoiceTags } from "./premiumWriter";
import { askClaude, askGemini, goalTimesFromEvents, WATCH_FPS, watchableCopy } from "./simpleCommentary";

type Report = (report: Record<string, unknown>) => void;

export type EngineInput = {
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
  videoPath: string;
  workDir: string;
  onReport?: Report;
};

export type EngineLine = { startSeconds: number; text: string; energy: "calm" | "building" | "peak"; voice: string[]; goalWord: string | null };
export type EngineCrowd = { atSeconds: number; kind: "swell" | "ooh" | "roar" | "applause" };
export type EngineReply = {
  isFootball: boolean;
  star: { found: boolean; howRecognised: string; confidence: number };
  goals: Array<{ atSeconds: number; confidence: number }>;
  lines: EngineLine[];
  crowd: EngineCrowd[];
  description: string;
};

/** Goals Gemini is this sure of are taken as seen; below it, one focused second look. */
const SURE_GOAL = 0.85;
/** Only a confident "no" from the second look overrules the eyewitness. */
const OVERRULE_GOAL = 0.7;
const MAX_SECOND_LOOKS = 2;
const MAX_LINES = 30;

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
const share = (value: unknown): number => {
  const n = num(value);
  if (n === null) return 0.5;
  return Math.max(0, Math.min(1, n > 1 && n <= 100 ? n / 100 : n));
};
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** Lenient: tidy what can be used, drop what can't, never throw over a detail. */
export function readReply(raw: unknown, durationSeconds: number): EngineReply {
  const reply = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const lines = (Array.isArray(reply.lines) ? reply.lines : []).flatMap((item): EngineLine[] => {
    const line = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const at = num(line.startSeconds);
    const words = text(line.text, 400);
    if (at === null || !words || at < 0 || at >= durationSeconds - 0.2) return [];
    const energy = line.energy === "calm" || line.energy === "building" || line.energy === "peak" ? line.energy : "building";
    const goalWord = text(line.goalWord, 60);
    return [{ startSeconds: Math.round(at * 100) / 100, text: words, energy,
      voice: knownVoiceTags(Array.isArray(line.voice) ? line.voice.filter((t): t is string => typeof t === "string") : []),
      goalWord: goalWord && words.toLowerCase().includes(goalWord.toLowerCase()) ? goalWord : null }];
  }).sort((a, b) => a.startSeconds - b.startSeconds)
    .filter((line, i, all) => i === 0 || line.startSeconds > all[i - 1].startSeconds)
    .slice(0, MAX_LINES);
  const goals = (Array.isArray(reply.goals) ? reply.goals : []).flatMap(item => {
    const goal = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const at = num(goal.atSeconds);
    return at === null || at < 0 || at > durationSeconds ? [] : [{ atSeconds: Math.round(at * 100) / 100, confidence: share(goal.confidence ?? 0.9) }];
  }).sort((a, b) => a.atSeconds - b.atSeconds)
    .filter((goal, i, all) => i === 0 || goal.atSeconds - all[i - 1].atSeconds >= 2);
  const crowd = (Array.isArray(reply.crowd) ? reply.crowd : []).flatMap((item): EngineCrowd[] => {
    const cue = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const at = num(cue.atSeconds);
    return at !== null && at >= 0 && at < durationSeconds && ["swell", "ooh", "roar", "applause"].includes(cue.kind as string)
      ? [{ atSeconds: at, kind: cue.kind as EngineCrowd["kind"] }] : [];
  }).slice(0, 8);
  const star = (reply.star && typeof reply.star === "object" ? reply.star : {}) as Record<string, unknown>;
  return {
    isFootball: reply.isFootball !== false,
    star: { found: star.found !== false, howRecognised: text(star.howRecognised, 400), confidence: share(star.confidence ?? 0.7) },
    goals, lines, crowd, description: text(reply.description, 12000),
  };
}

const delivery = { calm: "steady", building: "urgent rising", peak: "explosive" } as const;

/**
 * Lines → stored segments. Each confirmed goal locks the line that calls it
 * (the writer's marked goal cry, or the nearest line to the goal); nothing else
 * is locked. Crowd cues ride along as before.
 */
export function toSegments(lines: EngineLine[], crowd: EngineCrowd[], goals: number[], durationSeconds: number,
  author: "gemini" | "claude", language: CommentaryLanguage): CommentarySegment[] {
  const segments = lines.map((line, i) => ({
    startSeconds: line.startSeconds,
    targetDurationSeconds: Math.max(0.5, (lines[i + 1]?.startSeconds ?? durationSeconds) - line.startSeconds),
    spokenText: line.text,
    delivery: `${delivery[line.energy]}${line.voice.length ? `; voice=${line.voice.join("+")}` : ""}; by=${author}`,
  }));
  const taken = new Set<number>();
  goals.forEach((at, g) => {
    const candidates = lines.map((line, i) => ({ line, i })).filter(({ i }) => !taken.has(i));
    const marked = candidates.filter(({ line }) => line.goalWord && line.startSeconds >= at - 4 && line.startSeconds <= at + 2);
    const nearby = candidates.filter(({ line }) => line.startSeconds >= at - 1.5 && line.startSeconds <= at + 2);
    const crying = nearby.filter(({ line }) => goalCry(line.text, language));
    const pick = (list: typeof candidates) => [...list].sort((a, b) => Math.abs(a.line.startSeconds - at) - Math.abs(b.line.startSeconds - at))[0];
    const chosen = pick(marked) ?? pick(crying) ?? pick(nearby);
    if (!chosen) return;
    taken.add(chosen.i);
    const word = chosen.line.goalWord ?? goalCry(chosen.line.text, language) ?? null;
    segments[chosen.i].delivery += `; must=g${g + 1}:goal@${at.toFixed(2)}${word ? `; goalword=${word.replace(/;/g, "")}` : ""}`;
  });
  for (const cue of crowd) {
    if (cue.kind === "roar" || !segments.length) continue; // goal roars come from the confirmed goals
    let owner = 0;
    segments.forEach((s, i) => { if (s.startSeconds <= cue.atSeconds + 0.01) owner = i; });
    segments[owner].delivery += `; crowd=${cue.kind}@${Math.round((cue.atSeconds - segments[owner].startSeconds) * 100) / 100}`;
  }
  return segments;
}

/** The timeline the rest of the system reads (goals for the crowd, the star, the description). */
export function toEvents(reply: EngineReply, goals: number[]): SportEvent[] {
  const story = reply.description.split(/(?<=[.!?])\s/)[0] ?? "";
  return [
    { kind: "story", timestampSeconds: 0, description: story.slice(0, 3000), confidence: 1 },
    { kind: "star", timestampSeconds: 0, description: reply.star.howRecognised, confidence: reply.star.found ? reply.star.confidence : 0 },
    ...(reply.description ? [{ kind: "telling", timestampSeconds: 0, description: reply.description, confidence: 1 }] : []),
    ...goals.map(at => ({ kind: "goal", timestampSeconds: at, description: "goal", confidence: 0.95,
      actorRole: "featured" as const, attributionConfidence: 1 })),
  ];
}

const sheetOf = (input: EngineInput): TeamSheetInput => ({
  focusMode: input.focusMode, playerName: input.playerName, teamName: input.teamName, playerRole: input.playerRole ?? null,
  playerCue: input.playerCue ?? null, focusNote: input.focusNote ?? null, personality: input.personality,
  language: input.language, voiceId: input.voiceId, durationSeconds: input.durationSeconds,
});

const asText = (lines: EngineLine[]) => lines.map(l => `${l.startSeconds.toFixed(1)}s  ${l.text}`).join("\n");

/** Goals the eyewitness wasn't sure of get one focused look; only a confident "no" removes one. */
async function confirmGoals(goals: EngineReply["goals"], video: Buffer, onReport?: Report): Promise<{ kept: number[]; overruled: number[] }> {
  const kept: number[] = [];
  const overruled: number[] = [];
  let looks = 0;
  for (const goal of goals) {
    if (goal.confidence >= SURE_GOAL || looks >= MAX_SECOND_LOOKS) { kept.push(goal.atSeconds); continue; }
    looks++;
    try {
      const verdict = goalCheckSchema.parse(await askGemini(goalCheckPrompt(goal.atSeconds), video, WATCH_FPS.goalCheck, "goal second look"));
      onReport?.({ stage: "goal-second-look", at: goal.atSeconds, verdict });
      if (!verdict.goal && verdict.confidence >= OVERRULE_GOAL) overruled.push(goal.atSeconds);
      else kept.push(verdict.goal && Math.abs(verdict.atSeconds - goal.atSeconds) <= 2 ? verdict.atSeconds : goal.atSeconds);
    } catch {
      kept.push(goal.atSeconds); // an unavailable check never removes what the eyewitness saw
    }
  }
  return { kept, overruled };
}

const judgeSchema = z.object({ winner: z.string(), faultsA: z.array(z.string()).catch([]).default([]), faultsB: z.array(z.string()).catch([]).default([]), why: z.string().catch("").default("") });
const winnerOf = (value: string): "A" | "B" | null => /\bB\b|^b$/i.test(value.trim()) ? "B" : /\bA\b|^a$/i.test(value.trim()) ? "A" : null;

/** Gemini picks between the two commentaries, blind, both orders at once. Never throws. */
async function pick(video: Buffer, sheet: TeamSheetInput, gemini: EngineLine[], claude: EngineLine[], onReport?: Report): Promise<"gemini" | "claude"> {
  const verdicts = await Promise.all(([["gemini", "claude"], ["claude", "gemini"]] as const).map(async ([a, b]) => {
    try {
      const calls = { gemini, claude };
      const v = judgeSchema.parse(await askGemini(judgeBrief({ ...sheet, a: asText(calls[a]), b: asText(calls[b]) }), video, WATCH_FPS.finalCheck, "judge"));
      const w = winnerOf(v.winner);
      return w ? { winner: w === "A" ? a : b, faults: { [a]: v.faultsA.length, [b]: v.faultsB.length } as Record<"gemini" | "claude", number>, why: v.why } : null;
    } catch { return null; }
  }));
  const valid = verdicts.filter((v): v is NonNullable<typeof v> => v !== null);
  const faults = { gemini: valid.reduce((n, v) => n + v.faults.gemini, 0), claude: valid.reduce((n, v) => n + v.faults.claude, 0) };
  const votes = { gemini: valid.filter(v => v.winner === "gemini").length, claude: valid.filter(v => v.winner === "claude").length };
  const winner = faults.gemini === 0 && faults.claude > 0 ? "gemini" : faults.claude === 0 && faults.gemini > 0 ? "claude"
    : votes.claude > votes.gemini ? "claude" : "gemini";
  onReport?.({ stage: "judge", verdicts: valid, votes, faults, winner });
  return winner;
}

export function partnerEnabled(env = process.env): boolean {
  return env.COMMENTARY_PARTNER?.trim().toLowerCase() !== "off";
}

/** Watch and commentate. Returns the timeline and the commentary to voice. */
export async function commentate(input: EngineInput): Promise<{ events: SportEvent[]; segments: CommentarySegment[] }> {
  const sheet = sheetOf(input);
  const video = await watchableCopy(input.videoPath, input.workDir);
  // The description for Claude comes from the signed-off watching brief (no
  // persona), in parallel with the commentary: the persona never colours it.
  const describing = partnerEnabled()
    ? askGemini(watchBrief(sheet), video, WATCH_FPS.see, "describe")
      .then(raw => text((raw as Record<string, unknown> | null)?.telling, 12000)).catch(() => "")
    : Promise.resolve("");
  let reply = readReply(await askGemini(commentateBrief(sheet), video, WATCH_FPS.see, "commentate"), input.durationSeconds);
  if (!reply.isFootball) throw new Error("NOT_FOOTBALL");
  if (!reply.lines.length) {
    // One more go before giving up: an empty commentary is a hiccup, not a verdict.
    reply = readReply(await askGemini(commentateBrief(sheet), video, WATCH_FPS.see, "commentate"), input.durationSeconds);
    if (!reply.isFootball) throw new Error("NOT_FOOTBALL");
    if (!reply.lines.length) throw new Error("COMMENTARY_EMPTY");
  }
  const { kept, overruled } = await confirmGoals(reply.goals, video, input.onReport);
  if (overruled.length) {
    // The closer look says a "goal" wasn't one: the eyewitness recommentates that moment.
    const fixed = readReply(await askGemini([
      commentateBrief(sheet), "",
      "YOUR COMMENTARY SO FAR (data):", asText(reply.lines), "",
      `On a closer look, the ball did not cross the line at ${overruled.map(t => `${t.toFixed(1)}s`).join(", ")}: that was not a goal. Commentate on it again with that in mind; keep everything else that was great.`,
    ].join("\n"), video, WATCH_FPS.see, "recommentate").catch(() => null), input.durationSeconds);
    if (fixed.lines.length) reply = { ...reply, lines: fixed.lines, crowd: fixed.crowd };
  }
  input.onReport?.({ stage: "commentate", author: "gemini", goals: kept, overruled, star: reply.star, lines: asText(reply.lines) });
  reply = { ...reply, description: await describing };
  input.onReport?.({ stage: "describe", description: reply.description });

  let author: "gemini" | "claude" = "gemini";
  let lines = reply.lines;
  let crowd = reply.crowd;
  if (partnerEnabled() && reply.description) {
    try {
      const partner = readReply(await askClaude(commentateBrief(sheet, { description: reply.description })), input.durationSeconds);
      input.onReport?.({ stage: "commentate", author: "claude", lines: asText(partner.lines) });
      if (partner.lines.length && await pick(video, sheet, reply.lines, partner.lines, input.onReport) === "claude") {
        author = "claude"; lines = partner.lines; crowd = partner.crowd;
      }
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Partner commentary unavailable");
    }
  }
  return { events: toEvents(reply, kept), segments: toSegments(lines, crowd, kept, input.durationSeconds, author, input.language) };
}

/**
 * Fit to the real recording: the commentary's author rewrites it with the
 * measured timings (Gemini with the clip in front of it).
 */
export async function recommentateToFit(input: EngineInput & { previous: CommentarySegment[]; notes: string[]; events: SportEvent[] }): Promise<CommentarySegment[]> {
  const sheet = sheetOf(input);
  const goals = goalTimesFromEvents(input.events);
  const claudeWrote = input.previous.some(s => /;\s*by=claude/.test(s.delivery));
  const description = input.events.find(e => e.kind === "telling")?.description ?? "";
  const previous = input.previous.map(s => `${s.startSeconds.toFixed(1)}s  ${s.spokenText}`).join("\n");
  const ask = [
    claudeWrote && description ? commentateBrief(sheet, { description }) : commentateBrief(sheet), "",
    "YOUR COMMENTARY AS RECORDED (data):", previous, "",
    "When your voice recorded it:", ...input.notes.map(n => `- ${n}`), "",
    "Rewrite it so it fits the clip exactly, keeping everything that was great about it.",
  ].join("\n");
  const raw = claudeWrote && description
    ? await askClaude(ask)
    : await askGemini(ask, await watchableCopy(input.videoPath, input.workDir), WATCH_FPS.see, "fit");
  const reply = readReply(raw, input.durationSeconds);
  if (!reply.lines.length) throw new Error("COMMENTARY_EMPTY");
  return toSegments(reply.lines, reply.crowd, goals, input.durationSeconds, claudeWrote && description ? "claude" : "gemini", input.language);
}
