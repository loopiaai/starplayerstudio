import {
  commentaryJobsTable,
  commentaryUploadIntentsTable,
  commentaryUploadsTable,
  db,
} from "@workspace/db";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  deletePrivateObject,
  uploadLocalFileToPrivateStorage,
} from "./commentaryStorage";
import { retentionCutoff } from "./commentaryRetention";
import { logger } from "./logger";
import { getUncachableStripeClient } from "./stripeClient";

async function deleteLocal(file: string | null): Promise<void> {
  if (file) await rm(file, { force: true });
}

/** Objects are removed before their references; a failure remains retryable. */
export async function deleteOwnedJobMedia(
  jobId: string,
  ownerId: string,
  root: string,
): Promise<"deleted" | "missing" | "processing" | "payment_confirming"> {
  return db.transaction(async (tx) => {
    const [initial] = await tx.select({ uploadId: commentaryJobsTable.uploadId })
      .from(commentaryJobsTable)
      .where(and(eq(commentaryJobsTable.id, jobId), eq(commentaryJobsTable.ownerId, ownerId)));
    if (!initial) return "missing";
    const [upload] = await tx.select().from(commentaryUploadsTable)
      .where(and(eq(commentaryUploadsTable.id, initial.uploadId), eq(commentaryUploadsTable.ownerId, ownerId)))
      .for("update");
    if (!upload) return "missing";
    const jobs = await tx.select().from(commentaryJobsTable)
      .where(eq(commentaryJobsTable.uploadId, upload.id)).for("update");
    const job = jobs.find(item => item.id === jobId && item.ownerId === ownerId);
    if (!job) return "missing";
    if (job.status === "processing") return "processing";
    if (job.status === "awaiting_payment" && job.stripeCheckoutSessionId) {
      const stripe = await getUncachableStripeClient();
      const checkout = await stripe.checkout.sessions.retrieve(job.stripeCheckoutSessionId);
      if (checkout.status === "complete" && checkout.payment_status === "paid") return "payment_confirming";
      if (checkout.status === "open") await stripe.checkout.sessions.expire(checkout.id);
    }
    if (job.resultObjectPath) await deletePrivateObject(job.resultObjectPath);
    await deleteLocal(job.resultPath);
    await rm(path.join(root, "work", job.id), { recursive: true, force: true });
    await tx.delete(commentaryJobsTable).where(eq(commentaryJobsTable.id, job.id));
    if (jobs.length === 1) {
      if (upload.sourceObjectPath) await deletePrivateObject(upload.sourceObjectPath);
      await deleteLocal(upload.sourcePath);
      await tx.delete(commentaryUploadsTable).where(eq(commentaryUploadsTable.id, upload.id));
    }
    return "deleted";
  });
}

export async function cleanupExpiredMedia(root: string): Promise<void> {
  // A staged upload stays tracked beyond its signed PUT URL's lifetime. Once
  // expired, no client can recreate it after this deletion.
  const expiredIntents = await db.select().from(commentaryUploadIntentsTable)
    .where(lt(commentaryUploadIntentsTable.expiresAt, new Date()));
  for (const intent of expiredIntents) {
    try {
      await deletePrivateObject(intent.objectPath);
      await db.delete(commentaryUploadIntentsTable).where(eq(commentaryUploadIntentsTable.id, intent.id));
    } catch (error) {
      logger.warn({ errorName: name(error) }, "Expired staged upload removal will be retried");
    }
  }

  const expired = await db.select({ id: commentaryUploadsTable.id })
    .from(commentaryUploadsTable).where(lt(commentaryUploadsTable.createdAt, retentionCutoff()));
  for (const candidate of expired) {
    try {
      await db.transaction(async (tx) => {
        const [upload] = await tx.select().from(commentaryUploadsTable)
          .where(and(
            eq(commentaryUploadsTable.id, candidate.id),
            lt(commentaryUploadsTable.createdAt, retentionCutoff()),
          )).for("update");
        if (!upload) return;
        const jobs = await tx.select().from(commentaryJobsTable)
          .where(eq(commentaryJobsTable.uploadId, upload.id)).for("update");
        if (jobs.some(job => job.status === "processing")) return;
        for (const job of jobs) {
          if (job.resultObjectPath) await deletePrivateObject(job.resultObjectPath);
          await deleteLocal(job.resultPath);
          await rm(path.join(root, "work", job.id), { recursive: true, force: true });
        }
        if (upload.sourceObjectPath) await deletePrivateObject(upload.sourceObjectPath);
        await deleteLocal(upload.sourcePath);
        await tx.delete(commentaryJobsTable).where(eq(commentaryJobsTable.uploadId, upload.id));
        await tx.delete(commentaryUploadsTable).where(eq(commentaryUploadsTable.id, upload.id));
      });
    } catch (error) {
      logger.warn({ errorName: name(error) }, "Expired media removal will be retried");
    }
  }
}

/** Idempotent content backfill, not a schema migration. Never re-renders clips. */
export async function migrateLegacyMedia(): Promise<void> {
  const uploads = await db.select().from(commentaryUploadsTable).where(and(
    isNull(commentaryUploadsTable.sourceObjectPath),
    gt(commentaryUploadsTable.createdAt, retentionCutoff()),
  ));
  for (const upload of uploads) {
    if (!upload.sourcePath || !(await nonempty(upload.sourcePath))) continue;
    let objectPath: string | null = null;
    try {
      objectPath = await uploadLocalFileToPrivateStorage(
        upload.sourcePath, upload.ownerId, upload.mimeType, "sources",
      );
      const updated = await db.update(commentaryUploadsTable).set({ sourceObjectPath: objectPath })
        .where(and(eq(commentaryUploadsTable.id, upload.id), isNull(commentaryUploadsTable.sourceObjectPath)))
        .returning({ id: commentaryUploadsTable.id });
      if (!updated.length) await deletePrivateObject(objectPath);
      objectPath = null;
    } catch (error) {
      if (objectPath) await deletePrivateObject(objectPath).catch(() => undefined);
      throw error;
    }
  }
  const jobs = await db.select({ job: commentaryJobsTable })
    .from(commentaryJobsTable).innerJoin(
      commentaryUploadsTable, eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    ).where(and(
      isNull(commentaryJobsTable.resultObjectPath),
      eq(commentaryJobsTable.status, "completed"),
      gt(commentaryUploadsTable.createdAt, retentionCutoff()),
    ));
  for (const { job } of jobs) {
    if (!job.resultPath || !(await nonempty(job.resultPath))) continue;
    let objectPath: string | null = null;
    try {
      objectPath = await uploadLocalFileToPrivateStorage(job.resultPath, job.ownerId, "video/mp4");
      const updated = await db.update(commentaryJobsTable).set({ resultObjectPath: objectPath })
        .where(and(eq(commentaryJobsTable.id, job.id), isNull(commentaryJobsTable.resultObjectPath)))
        .returning({ id: commentaryJobsTable.id });
      if (!updated.length) await deletePrivateObject(objectPath);
      objectPath = null;
    } catch (error) {
      if (objectPath) await deletePrivateObject(objectPath).catch(() => undefined);
      throw error;
    }
  }
  const [remaining] = await db.select({ count: sql<number>`count(*)::int` })
    .from(commentaryUploadsTable).where(and(
      isNull(commentaryUploadsTable.sourceObjectPath),
      gt(commentaryUploadsTable.createdAt, retentionCutoff()),
    ));
  logger.info({ unavailableLegacySources: remaining?.count ?? 0 }, "Private media migration completed");
}

async function nonempty(file: string): Promise<boolean> {
  try { return (await stat(file)).size > 0; } catch { return false; }
}

function name(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
