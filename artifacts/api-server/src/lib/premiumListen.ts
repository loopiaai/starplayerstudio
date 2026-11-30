/**
 * FINAL CHECK. Gemini watches and listens to the exact file the customer
 * will receive, as a viewer would, and reports what it actually hears. The
 * pass/fail decision is made here in code: every essential call heard
 * clearly in its window, the right action, the right player, no early or
 * false "goal", no cut-off words, the voice never buried by the crowd.
 */
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod/v4";
import type { CommentarySegment } from "@workspace/db";

const execFileAsync = promisify(execFile);

export const listenSchema = z.object({
  transcript: z.string().max(4000).default(""),
  mustCalls: z.array(z.object({
    id: z.string(),
    heardClearly: z.boolean(),
    heardAtSeconds: z.number().nullable().default(null),
  })).default([]),
  goalWordHeardAtSeconds: z.array(z.number()).default([]),
  wordsCutOff: z.boolean(),
  voiceBuriedByCrowd: z.boolean(),
  wrongPlayerCredited: z.boolean().default(false),
  namesHeard: z.array(z.object({ name: z.string(), heard: z.boolean() })).default([]),
  contradictsPlay: z.boolean(),
  notes: z.string().max(1000).default(""),
});
export type ListenResult = z.infer<typeof listenSchema>;

export type MustCall = { id: string; kind: string; atSeconds: number; text: string };

/** Essential calls from the delivered script ("; must=<id>:<kind>@<seconds>"). */
export function mustCallsFrom(segments: CommentarySegment[]): MustCall[] {
  return segments.flatMap(segment => [...segment.delivery.matchAll(/;\s*must=([\w-]+):([\w-]+)@(-?\d+(?:\.\d+)?)/g)]
    .map(match => ({ id: match[1], kind: match[2], atSeconds: Number(match[3]), text: segment.spokenText })));
}

export function listenPrompt(calls: MustCall[], names: string[] = []): string {
  return [
    "Watch and listen to this finished football highlight with commentary, exactly as a viewer would.",
    "Transcribe the commentary you actually hear, and note every second at which the word \"goal\" (or gol/gool/هدف/جول/قول/غول) is shouted.",
    `These essential calls must be heard clearly, close to these times: ${JSON.stringify(calls.map(c => ({ id: c.id, moment: c.kind, at: Number(c.atSeconds.toFixed(2)), line: c.text })))}`,
    "Also judge from what you see and hear: is any word cut off? Is the voice ever buried under the crowd? Is an action credited to the wrong player? Does anything said contradict the play (for example a goal called when the ball did not go in)?",
    names.length ? `These names must be spoken somewhere in the commentary: ${JSON.stringify(names)}. Judge by how they SOUND: accept any reasonable pronunciation, accent, spelling or transliteration (for example a name said in Arabic or Portuguese).` : "",
    "Excited shouting, long goal cries and accents are good, not faults. Do not invent problems.",
    "Reply in JSON only: {\"transcript\":\"...\",\"mustCalls\":[{\"id\":\"m1\",\"heardClearly\":true,\"heardAtSeconds\":0.0}],\"goalWordHeardAtSeconds\":[0.0],\"wordsCutOff\":false,\"voiceBuriedByCrowd\":false,\"wrongPlayerCredited\":false,\"namesHeard\":[{\"name\":\"...\",\"heard\":true}],\"contradictsPlay\":false,\"notes\":\"...\"}",
  ].filter(Boolean).join("\n");
}

/** Allowance for the reviewer's own timing imprecision. */
const HEARD_TOLERANCE = 0.75;

export function listenVerdict(result: ListenResult, calls: MustCall[], names: string[] = []): { pass: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const name of names) {
    if (!result.namesHeard.find(n => n.name.trim().toLowerCase() === name.trim().toLowerCase())?.heard) {
      problems.push(`name ${JSON.stringify(name)} not heard`);
    }
  }
  for (const call of calls) {
    const heard = result.mustCalls.find(m => m.id === call.id);
    if (!heard?.heardClearly) { problems.push(`${call.kind} call ${call.id} not heard clearly`); continue; }
    const [from, to] = call.kind === "goal" ? [call.atSeconds, call.atSeconds + 0.5] : [call.atSeconds - 0.3, call.atSeconds + 1];
    if (heard.heardAtSeconds !== null &&
      (heard.heardAtSeconds < from - HEARD_TOLERANCE || heard.heardAtSeconds > to + HEARD_TOLERANCE)) {
      problems.push(`${call.kind} call ${call.id} heard at ${heard.heardAtSeconds}s, expected ${from.toFixed(2)}–${to.toFixed(2)}s`);
    }
  }
  const goals = calls.filter(c => c.kind === "goal").map(c => c.atSeconds);
  for (const heardAt of result.goalWordHeardAtSeconds) {
    if (!goals.some(g => heardAt >= g - HEARD_TOLERANCE)) problems.push(`"goal" heard at ${heardAt}s before or without a confirmed goal`);
  }
  if (result.wordsCutOff) problems.push("words cut off");
  if (result.voiceBuriedByCrowd) problems.push("voice buried by crowd");
  if (result.wrongPlayerCredited) problems.push("action credited to the wrong player");
  if (result.contradictsPlay) problems.push("commentary contradicts the play");
  return { pass: problems.length === 0, problems };
}

/** A small review copy of the delivered file, keeping the audio at good quality. */
export async function reviewCopy(videoPath: string, workDir: string): Promise<Buffer> {
  const out = path.join(workDir, "final-check.mp4");
  for (const height of [640, 480, 360]) {
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
      "-vf", `fps=12,scale=-2:'min(${height},ih)'`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "31",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    const bytes = await readFile(out);
    if (bytes.length <= 7 * 1024 * 1024) {
      await rm(out, { force: true });
      return bytes;
    }
  }
  await rm(out, { force: true });
  throw new Error("FINAL_CHECK_COPY_TOO_LARGE");
}

export function premiumListenEnabled(): boolean {
  return process.env.PREMIUM_LISTEN_CHECK !== "off";
}
