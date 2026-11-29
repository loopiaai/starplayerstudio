import { commentaryUploadsTable, db, type FootballPrecheckResult } from "@workspace/db";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ensureLocalPrivateSource } from "./commentaryStorage";
import { precheckFootballClip } from "./footballAnalysis";
import { logger } from "./logger";
import { extractFrames } from "./mediaTools";

/**
 * Pre-payment football screening. Runs once per upload; the verdict is stored
 * on the upload so checkout, retries and the paid pipeline all reuse it.
 */
const inFlight = new Map<string, Promise<FootballPrecheckResult>>();

/** Upper bound for a single screening, including download and frame extraction. */
export const PRECHECK_DEADLINE_MS = 150 * 1000;

export class PrecheckUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("FOOTBALL_PRECHECK_UNAVAILABLE");
    this.name = "PrecheckUnavailableError";
    this.cause = cause;
  }
}

type PrecheckDeps = {
  root: string;
  run?: (sourcePath: string, workDir: string, durationSeconds: number) => Promise<FootballPrecheckResult>;
};

async function defaultRun(sourcePath: string, workDir: string, durationSeconds: number) {
  const frames = await extractFrames(sourcePath, path.join(workDir, "frames"));
  return precheckFootballClip(frames, durationSeconds);
}

export function ensureFootballPrecheck(uploadId: string, deps: PrecheckDeps): Promise<FootballPrecheckResult> {
  const existing = inFlight.get(uploadId);
  if (existing) return existing;
  const promise = runPrecheck(uploadId, deps).finally(() => inFlight.delete(uploadId));
  inFlight.set(uploadId, promise);
  return promise;
}

/** Fire-and-forget start used right after an upload is validated. */
export function startFootballPrecheck(uploadId: string, deps: PrecheckDeps): void {
  void ensureFootballPrecheck(uploadId, deps).catch((error: unknown) => {
    logger.warn(
      { uploadId, errorName: error instanceof Error ? error.name : "UnknownError" },
      "Background football check failed; it will run again at checkout",
    );
  });
}

async function runPrecheck(uploadId: string, { root, run = defaultRun }: PrecheckDeps): Promise<FootballPrecheckResult> {
  const [upload] = await db.select().from(commentaryUploadsTable)
    .where(eq(commentaryUploadsTable.id, uploadId)).limit(1);
  if (!upload) throw new Error("UPLOAD_NOT_FOUND");
  if (upload.footballCheck) return upload.footballCheck;
  if (!upload.sourceObjectPath) throw new Error("SOURCE_CLIP_UNAVAILABLE");

  const workDir = path.join(root, "prechecks", `${uploadId}-${randomUUID()}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    await mkdir(workDir, { recursive: true });
    const sourcePath = path.join(workDir, "source-video");
    const work = (async () => {
      await ensureLocalPrivateSource(upload.sourceObjectPath!, upload.sizeBytes, sourcePath);
      return run(sourcePath, workDir, upload.durationSeconds);
    })();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("FOOTBALL_PRECHECK_TIMEOUT")), PRECHECK_DEADLINE_MS);
      timer.unref?.();
    });
    let verdict: FootballPrecheckResult;
    try {
      verdict = await Promise.race([work, deadline]);
    } catch (error) {
      throw new PrecheckUnavailableError(error);
    }
    await db.update(commentaryUploadsTable)
      .set({ footballCheck: verdict, footballCheckedAt: new Date() })
      .where(eq(commentaryUploadsTable.id, uploadId));
    logger.info(
      { uploadId, passed: verdict.passed, events: verdict.events.length },
      "Football pre-payment check finished",
    );
    return verdict;
  } finally {
    if (timer) clearTimeout(timer);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
