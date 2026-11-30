/**
 * STAGE 6 — LISTEN. Before a customer sees a clip, the video model watches
 * and listens to the finished mix, as a viewer would. It must hear every
 * must-call line (each goal call, the star's moment) clearly at its moment,
 * with no words cut off, the voice never buried by the crowd, and nothing
 * that contradicts the play. A clip that fails is redone with a fresh
 * script; it is never shipped.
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
  wordsCutOff: z.boolean(),
  voiceBuriedByCrowd: z.boolean(),
  contradictsPlay: z.boolean(),
  notes: z.string().max(1000).default(""),
});
export type ListenResult = z.infer<typeof listenSchema>;

export type MustCall = { id: string; atSeconds: number; text: string };

export function mustCallsFrom(tracks: Array<{ startSeconds: number; segment: CommentarySegment }>): MustCall[] {
  return tracks.flatMap(track => [...track.segment.delivery.matchAll(/;\s*must=([\w-]+)/g)]
    .map(match => ({ id: match[1], atSeconds: track.startSeconds, text: track.segment.spokenText })));
}

export function listenPrompt(mustCalls: MustCall[]): string {
  return [
    "Watch and listen to this finished football highlight with commentary, exactly as a viewer would.",
    "Transcribe the commentary you actually hear.",
    `These lines must be heard clearly, close to these times: ${JSON.stringify(mustCalls.map(m => ({ id: m.id, at: Number(m.atSeconds.toFixed(2)), line: m.text })))}`,
    "Also judge: is any word cut off mid-word? Is the voice ever buried under the crowd so it is hard to follow? Does anything said contradict what is visibly happening (for example a goal called when the ball did not go in)?",
    "Excited shouting, long goal cries and accents are good, not faults. Do not invent problems.",
    "Return JSON only: {\"transcript\":\"...\",\"mustCalls\":[{\"id\":\"m1\",\"heardClearly\":true,\"heardAtSeconds\":0.0}],\"wordsCutOff\":false,\"voiceBuriedByCrowd\":false,\"contradictsPlay\":false,\"notes\":\"...\"}",
  ].join("\n");
}

/** The decision is made here, in code, from the observations. */
export function listenVerdict(result: ListenResult, mustCalls: MustCall[]): { pass: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const call of mustCalls) {
    const heard = result.mustCalls.find(m => m.id === call.id);
    if (!heard?.heardClearly) problems.push(`must-call ${call.id} not heard clearly`);
    else if (heard.heardAtSeconds !== null && Math.abs(heard.heardAtSeconds - call.atSeconds) > 1.5) {
      problems.push(`must-call ${call.id} heard at ${heard.heardAtSeconds}s, expected ${call.atSeconds.toFixed(2)}s`);
    }
  }
  if (result.wordsCutOff) problems.push("words cut off");
  if (result.voiceBuriedByCrowd) problems.push("voice buried by crowd");
  if (result.contradictsPlay) problems.push("commentary contradicts the play");
  return { pass: problems.length === 0, problems };
}

/** A small review copy of the finished mix, keeping the audio at good quality. */
export async function reviewCopy(videoPath: string, workDir: string): Promise<Buffer> {
  const out = path.join(workDir, "listen-review.mp4");
  await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath,
    "-vf", "fps=12,scale='min(640,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  const bytes = await readFile(out);
  await rm(out, { force: true });
  if (bytes.length > 15 * 1024 * 1024) throw new Error("LISTEN_REVIEW_TOO_LARGE");
  return bytes;
}

export function premiumListenEnabled(): boolean {
  return process.env.PREMIUM_LISTEN_CHECK !== "off";
}
