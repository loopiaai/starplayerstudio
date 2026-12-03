/**
 * THE COMMENTARY ENGINE. One commentator, Gemini, who has watched the clip.
 *   1. WATCH: with the best eyes in football and a scout's pen it writes down
 *      the clip from the first frame (no persona) and names the moment the
 *      clip exists for; then a closer look at the seconds around that moment,
 *      every frame, following the ball to where it ends up: when sure, that
 *      look decides what the moment was and whether it was a goal.
 *   2. COMMENTATE: with the clip in front of it, its own notes and the moment,
 *      it writes the commentary in the customer's persona, language and voice,
 *      marking its goals and its goal cry. The verified moment settles the
 *      goal line near it; a declared goal elsewhere it wasn't sure of gets a
 *      look; then
 *      it hears its first take back against the clip and takes it again,
 *      better. Nothing is rejected.
 *   3. FIT: the voice records it; if a line runs long, Gemini is shown the
 *      real timings and rewrites. The code lands the goal cry on the goal.
 * Nothing here can reject a commentary. Replies are read leniently: odd
 * pieces are tidied or dropped. Only "not football" ends a clip.
 */
import type { CommentaryPersonality, CommentarySegment, SportEvent } from "@workspace/db";
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { commentateBrief, verifyMomentBrief, watchBrief, type KeyMoment, type TeamSheetInput } from "./commentaryBriefs";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { goalCry } from "./goalPerformance";
import { goalCheckPrompt, goalCheckSchema } from "./premiumTimeline";
import { knownVoiceTags } from "./premiumWriter";
import { askGemini, goalTimesFromEvents, WATCH_FPS, watchableCopy, WRITE_MODEL } from "./simpleCommentary";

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
export type Notes = { isFootball: boolean; notes: string; story: string; moment: KeyMoment | null;
  /** What the closer look at the moment decided about the goal line, when it was sure: a goal at this second, or no goal. */
  verified: { goal: boolean; atSeconds: number } | null;
  star: { found: boolean; howRecognised: string; confidence: number } };
export type Commentary = { goals: Array<{ atSeconds: number; confidence: number }>; lines: EngineLine[]; crowd: EngineCrowd[] };

/** Goals Gemini is this sure of are taken as seen; below it, one focused closer look. */
const SURE_GOAL = 0.85;
/** Only a confident "no" from the closer look overrules the eyewitness. */
const OVERRULE_GOAL = 0.7;
const MAX_CLOSER_LOOKS = 2;
const MAX_LINES = 30;
/** The closer look at the moment: from this long before it to this long after (the ball has to land), every frame. */
const MOMENT_BEFORE = 1.5;
const MOMENT_AFTER = 2.5;
const MOMENT_FPS = 24;
/** The closer look decides the moment only when it is this sure; below that it adds what it saw without overruling. */
const SURE_MOMENT = 0.8;
const execFileAsync = promisify(execFile);

const num = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
const share = (value: unknown, fallback: number): number => {
  const n = num(value);
  if (n === null) return fallback;
  return Math.max(0, Math.min(1, n > 1 && n <= 100 ? n / 100 : n));
};
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const object = (value: unknown) => (value && typeof value === "object" ? value : {}) as Record<string, unknown>;

/** The moment the clip exists for: as the watcher named it, else its most important listed moment. */
function readMoment(reply: Record<string, unknown>): KeyMoment | null {
  const named = object(reply.theMoment);
  const at = num(named.atSeconds);
  const what = text(named.what, 600) || text(named.description, 600);
  if (at !== null && at >= 0 && what) return { atSeconds: Math.round(at * 100) / 100, what };
  const listed = (Array.isArray(reply.moments) ? reply.moments : []).map(object)
    .map(m => ({ at: num(m.atSeconds), what: text(m.description, 600), importance: num(m.importance) ?? 1, star: m.starInvolved === true }))
    .filter(m => m.at !== null && m.at >= 0 && m.what)
    .sort((a, b) => b.importance - a.importance || Number(b.star) - Number(a.star))[0];
  return listed ? { atSeconds: Math.round(listed.at! * 100) / 100, what: listed.what } : null;
}

/** Step 1's reply, read leniently. */
export function readNotes(raw: unknown): Notes {
  const reply = object(raw);
  const star = object(reply.star);
  return {
    isFootball: reply.isFootball !== false,
    notes: text(reply.telling, 12000) || text(reply.description, 12000),
    story: text(reply.story, 3000),
    moment: readMoment(reply),
    verified: null,
    star: { found: star.found !== false, howRecognised: text(star.howRecognised, 400), confidence: share(star.confidence, 0.7) },
  };
}

/** Step 2's reply, read leniently: tidy what can be used, drop what can't, never throw over a detail. */
export function readCommentary(raw: unknown, durationSeconds: number): Commentary {
  const reply = object(raw);
  const lines = (Array.isArray(reply.lines) ? reply.lines : []).flatMap((item): EngineLine[] => {
    const line = object(item);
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
    const goal = object(item);
    const at = num(goal.atSeconds);
    return at === null || at < 0 || at > durationSeconds ? [] : [{ atSeconds: Math.round(at * 100) / 100, confidence: share(goal.confidence, 0.9) }];
  }).sort((a, b) => a.atSeconds - b.atSeconds)
    .filter((goal, i, all) => i === 0 || goal.atSeconds - all[i - 1].atSeconds >= 2);
  const crowd = (Array.isArray(reply.crowd) ? reply.crowd : []).flatMap((item): EngineCrowd[] => {
    const cue = object(item);
    const at = num(cue.atSeconds);
    return at !== null && at >= 0 && at < durationSeconds && ["swell", "ooh", "roar", "applause"].includes(cue.kind as string)
      ? [{ atSeconds: at, kind: cue.kind as EngineCrowd["kind"] }] : [];
  }).slice(0, 8);
  return { goals, lines, crowd };
}

const delivery = { calm: "steady", building: "urgent rising", peak: "explosive" } as const;

/**
 * Lines → stored segments. Each confirmed goal locks the line that calls it
 * (the commentator's marked goal cry, else the nearest line); nothing else is
 * locked. Crowd cues ride along.
 */
export function toSegments(lines: EngineLine[], crowd: EngineCrowd[], goals: number[], durationSeconds: number,
  language: CommentaryLanguage): CommentarySegment[] {
  const segments = lines.map((line, i) => ({
    startSeconds: line.startSeconds,
    targetDurationSeconds: Math.max(0.5, (lines[i + 1]?.startSeconds ?? durationSeconds) - line.startSeconds),
    spokenText: line.text,
    delivery: `${delivery[line.energy]}${line.voice.length ? `; voice=${line.voice.join("+")}` : ""}`,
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
    if (!segments.length) continue;
    // The sustained goal roar comes from the confirmed goals; a writer's roar near one is that roar.
    if (cue.kind === "roar" && goals.some(g => Math.abs(g - cue.atSeconds) < 3)) continue;
    let owner = 0;
    segments.forEach((s, i) => { if (s.startSeconds <= cue.atSeconds + 0.01) owner = i; });
    segments[owner].delivery += `; crowd=${cue.kind}@${Math.round((cue.atSeconds - segments[owner].startSeconds) * 100) / 100}`;
  }
  return segments;
}

/** The timeline the rest of the system reads: the goals (for the crowd), the star, the notes. */
export function toEvents(notes: Notes, goals: number[]): SportEvent[] {
  return [
    { kind: "story", timestampSeconds: 0, description: notes.story || notes.notes.split(/(?<=[.!?])\s/)[0]?.slice(0, 3000) || "", confidence: 1 },
    { kind: "star", timestampSeconds: 0, description: notes.star.howRecognised, confidence: notes.star.found ? notes.star.confidence : 0 },
    ...(notes.notes ? [{ kind: "telling", timestampSeconds: 0, description: notes.notes, confidence: 1 }] : []),
    ...(notes.moment ? [{ kind: "the_moment", timestampSeconds: notes.moment.atSeconds, description: notes.moment.what, confidence: 1 }] : []),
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

/**
 * The seconds around the moment, from the original file: the whole frame (the
 * net has to be in view), full detail, every frame. Returns the window too.
 */
export async function momentCopy(videoPath: string, workDir: string, atSeconds: number, durationSeconds: number):
  Promise<{ video: Buffer; from: number; to: number }> {
  const span = MOMENT_BEFORE + MOMENT_AFTER;
  const from = Math.max(0, Math.min(atSeconds - MOMENT_BEFORE, durationSeconds - span));
  const to = Math.min(durationSeconds, from + span);
  const out = path.join(workDir, "moment.mp4");
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", from.toFixed(2), "-t", (to - from).toFixed(2), "-i", videoPath,
    "-vf", `fps=${MOMENT_FPS},scale=-2:'min(1080,ih)'`, "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-movflags", "+faststart", out],
  { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  const video = await readFile(out);
  await rm(out, { force: true });
  return { video, from, to };
}

/**
 * THE MOMENT, VERIFIED. The one fact everything hangs on is what happened to
 * the ball at the moment, and the whole-clip pass gets fast things wrong. So
 * the same eyes look again at the seconds around it, every frame, following
 * the ball to where it ends up. When sure, that look decides the moment and
 * the goal line; when not, it adds what it saw. It never fails a clip.
 */
async function verifyMoment(input: EngineInput, sheet: TeamSheetInput, notes: Notes): Promise<Notes> {
  if (!notes.moment) return notes;
  try {
    const { video, from, to } = await momentCopy(input.videoPath, input.workDir, notes.moment.atSeconds, input.durationSeconds);
    const seen = object(await askGemini(verifyMomentBrief({ ...sheet, moment: notes.moment, from, to }), video, MOMENT_FPS, "verify moment"));
    const touch = text(seen.touch, 400);
    const outcome = text(seen.outcome, 600);
    const confidence = share(seen.confidence, 0);
    const goalAt = num(seen.goalAtSeconds);
    const goal = seen.goal === true;
    const unclear = (t: string) => !t || /^\[?unclear\]?\.?$/i.test(t);
    if (unclear(touch) && unclear(outcome)) {
      input.onReport?.({ stage: "moment-verified", from, to, used: false, touch: touch || null, outcome: outcome || null });
      return notes;
    }
    const sure = confidence >= SURE_MOMENT && !unclear(outcome);
    const at = goal && goalAt !== null && goalAt >= from - 0.5 && goalAt <= to + 0.5 ? Math.round(goalAt * 100) / 100 : notes.moment.atSeconds;
    const seenAs = [unclear(touch) ? "" : touch, unclear(outcome) ? "" : outcome].filter(Boolean).join(" ");
    const what = sure ? seenAs : `${notes.moment.what.replace(/\.\s*$/, "")}. Seen closer: ${seenAs}`;
    input.onReport?.({ stage: "moment-verified", from, to, used: true, decides: sure, touch, outcome, goal, goalAtSeconds: at, confidence, before: notes.moment.what, after: what });
    return { ...notes,
      moment: { atSeconds: goal && sure ? at : notes.moment.atSeconds, what },
      verified: sure ? { goal, atSeconds: at } : null,
      notes: `${notes.notes}\n\nA closer look at the moment at ${notes.moment.atSeconds.toFixed(1)}s, every frame${sure ? ", and this is what it was" : ""}: ${seenAs}` };
  } catch (error) {
    input.onReport?.({ stage: "moment-verified", skipped: error instanceof Error ? error.message : String(error) });
    return notes;
  }
}

/**
 * The goal line, settled. A declared goal near the verified moment follows that
 * verdict (goal: kept at its second; no goal: overruled). A verified goal nobody
 * declared is added. Elsewhere, a declared goal the writer wasn't sure of gets
 * one closer look; only a confident "no" removes one.
 */
async function confirmGoals(goals: Commentary["goals"], verified: Notes["verified"], video: Buffer, onReport?: Report):
  Promise<{ kept: number[]; overruled: number[]; found: number | null }> {
  const kept: number[] = [];
  const overruled: number[] = [];
  let looks = 0;
  let found: number | null = verified?.goal ? verified.atSeconds : null;
  for (const goal of goals) {
    if (verified && Math.abs(goal.atSeconds - verified.atSeconds) < 3) {
      if (verified.goal) { kept.push(verified.atSeconds); found = null; } else overruled.push(goal.atSeconds);
      continue;
    }
    if (goal.confidence >= SURE_GOAL || looks >= MAX_CLOSER_LOOKS) { kept.push(goal.atSeconds); continue; }
    looks++;
    try {
      const verdict = goalCheckSchema.parse(await askGemini(goalCheckPrompt(goal.atSeconds), video, WATCH_FPS.goalCheck, "goal closer look"));
      onReport?.({ stage: "goal-closer-look", at: goal.atSeconds, verdict });
      if (!verdict.goal && verdict.confidence >= OVERRULE_GOAL) overruled.push(goal.atSeconds);
      else kept.push(verdict.goal && Math.abs(verdict.atSeconds - goal.atSeconds) <= 2 ? verdict.atSeconds : goal.atSeconds);
    } catch {
      kept.push(goal.atSeconds); // an unavailable look never removes what the commentator saw
    }
  }
  if (found !== null) kept.push(found);
  kept.sort((a, b) => a - b);
  return { kept, overruled, found };
}

/** Watch, then commentate. Returns the timeline and the commentary to voice. */
export async function commentate(input: EngineInput): Promise<{ events: SportEvent[]; segments: CommentarySegment[] }> {
  const sheet = sheetOf(input);
  const video = await watchableCopy(input.videoPath, input.workDir);

  // 1. WATCH: the best eyes in football, plain and exact, from the first frame; no persona.
  let notes = readNotes(await askGemini(watchBrief(sheet), video, WATCH_FPS.see, "watch"));
  if (!notes.isFootball) throw new Error("NOT_FOOTBALL");
  if (!notes.notes) {
    notes = readNotes(await askGemini(watchBrief(sheet), video, WATCH_FPS.see, "watch"));
    if (!notes.isFootball) throw new Error("NOT_FOOTBALL");
  }
  input.onReport?.({ stage: "watch", star: notes.star, notes: notes.notes, moment: notes.moment });

  // 1b. THE MOMENT, VERIFIED: the seconds around it, every frame, the ball followed to where it ends up.
  notes = await verifyMoment(input, sheet, notes);

  // 2. COMMENTATE: with the clip, its own notes and the moment the clip exists for.
  const brief = commentateBrief({ ...sheet, notes: notes.notes || notes.story, moment: notes.moment });
  let commentary = readCommentary(await askGemini(brief, video, WATCH_FPS.see, "commentate", WRITE_MODEL()), input.durationSeconds);
  if (!commentary.lines.length) {
    // An empty commentary is a hiccup, not a verdict: one more go.
    commentary = readCommentary(await askGemini(brief, video, WATCH_FPS.see, "commentate", WRITE_MODEL()), input.durationSeconds);
    if (!commentary.lines.length) throw new Error("COMMENTARY_EMPTY");
  }
  // The goal line, settled: the verified moment decides near it; elsewhere a declared goal is checked.
  const { kept, overruled, found } = await confirmGoals(commentary.goals, notes.verified, video, input.onReport);
  const corrections: string[] = [];
  if (overruled.length) {
    corrections.push(`On a closer look, the ball did not cross the line at ${overruled.map(t => `${t.toFixed(1)}s`).join(", ")}: that was not a goal.`);
  }
  if (found !== null) {
    corrections.push(`On a closer look, the ball crossed the line at ${found.toFixed(1)}s: that was a goal, and it is the moment. Call it.`);
  }
  if (corrections.length) {
    // The commentator takes that moment again with what the closer look showed.
    const again = readCommentary(await askGemini([
      brief, "",
      "YOUR COMMENTARY SO FAR (data):", asText(commentary.lines), "",
      `${corrections.join(" ")} Commentate on it again with that in mind; keep everything else that was great.`,
    ].join("\n"), video, WATCH_FPS.see, "recommentate", WRITE_MODEL()).catch(() => null), input.durationSeconds);
    if (again.lines.length) commentary = { ...commentary, lines: again.lines, crowd: again.crowd };
  }
  input.onReport?.({ stage: "commentate", goals: kept, overruled, found, moment: notes.moment, lines: asText(commentary.lines) });

  // 3. THE SECOND TAKE: the commentator hears its first take against the clip and makes it better. Never rejects.
  const take2 = readCommentary(await askGemini([
    brief, "",
    "YOUR FIRST TAKE (data):", asText(commentary.lines), "",
    "Hear it back against the clip. Is it already talking as the clip opens? Does it build? Does it explode on the moment and call exactly what happened, as your notes have it? Is the last line the one they will quote? Where it does, keep it word for word. Where it doesn't, make it so. Return the whole commentary.",
  ].join("\n"), video, WATCH_FPS.see, "second take", WRITE_MODEL()).catch(() => null), input.durationSeconds);
  if (take2.lines.length) {
    input.onReport?.({ stage: "second-take", before: asText(commentary.lines), after: asText(take2.lines) });
    commentary = { ...commentary, lines: take2.lines, crowd: take2.crowd.length ? take2.crowd : commentary.crowd };
  }
  return { events: toEvents(notes, kept), segments: toSegments(commentary.lines, commentary.crowd, kept, input.durationSeconds, input.language) };
}

/** 3. FIT: the commentator rewrites with the real recorded timings, clip in front of it. */
export async function recommentateToFit(input: EngineInput & { previous: CommentarySegment[]; notes: string[]; events: SportEvent[] }): Promise<CommentarySegment[]> {
  const sheet = sheetOf(input);
  const goals = goalTimesFromEvents(input.events);
  const watched = input.events.find(e => e.kind === "telling")?.description
    ?? input.events.find(e => e.kind === "story")?.description ?? "";
  const named = input.events.find(e => e.kind === "the_moment");
  const moment = named ? { atSeconds: named.timestampSeconds, what: named.description } : null;
  const previous = input.previous.map(s => `${s.startSeconds.toFixed(1)}s  ${s.spokenText}`).join("\n");
  const ask = [
    commentateBrief({ ...sheet, notes: watched, moment }), "",
    "YOUR COMMENTARY AS RECORDED (data):", previous, "",
    "When your voice recorded it:", ...input.notes.map(n => `- ${n}`), "",
    "Rewrite it so it fits the clip exactly, keeping everything that was great about it.",
  ].join("\n");
  const video = await watchableCopy(input.videoPath, input.workDir);
  const commentary = readCommentary(await askGemini(ask, video, WATCH_FPS.see, "fit", WRITE_MODEL()), input.durationSeconds);
  if (!commentary.lines.length) throw new Error("COMMENTARY_EMPTY");
  return toSegments(commentary.lines, commentary.crowd, goals, input.durationSeconds, input.language);
}
