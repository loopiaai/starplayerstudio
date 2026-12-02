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
import { isGuestUserId } from "./guestSession";
import { getUncachableStripeClient } from "./stripeClient";

async function deleteLocal(file: string | null): Promise<void> {
  if (file) await rm(file, { force: true });
}

/** Objects are removed before their references; a failure remains retryable. */
export async function deleteOwnedJobMedia(
  jobId: string,
  ownerId: string,
  root: string,
  /** Scheduled cleanup only: delete only if still an abandoned, unpaid guest
   * clip older than this, re-checked under the row locks. Customer-requested
   * deletion passes nothing and keeps its existing behaviour. */
  abandonedGuestBefore?: Date,
): Promise<"deleted" | "missing" | "processing" | "payment_confirming" | "kept"> {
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
    if (abandonedGuestBefore && !(
      isGuestUserId(upload.ownerId) &&
      upload.createdAt < abandonedGuestBefore &&
      jobs.every(item => (item.status === "awaiting_payment" || item.status === "awaiting_signup") &&
        item.paidAt === null && isGuestUserId(item.ownerId))
    )) {
      // Paid, queued, claimed or too recent since the first look: keep it.
      return "kept";
    }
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

/** Unpaid guest uploads are removed after this long. */
export const GUEST_UNPAID_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Remove guest uploads that were never paid for after 24 hours. Never touches
 * a paid, queued, processing or completed clip, and defers to the Stripe check
 * in deleteOwnedJobMedia, which refuses a clip whose payment is confirming.
 * Then removes empty guest identities older than the retention period.
 */
export async function cleanupAbandonedGuestMedia(root: string, now = Date.now()): Promise<void> {
  const cutoff = new Date(now - GUEST_UNPAID_TTL_MS);
  const uploads = await db.select({ id: commentaryUploadsTable.id, ownerId: commentaryUploadsTable.ownerId })
    .from(commentaryUploadsTable)
    .where(and(
      sql`${commentaryUploadsTable.ownerId} LIKE 'guest\\_%'`,
      lt(commentaryUploadsTable.createdAt, cutoff),
    ));
  for (const upload of uploads) {
    try {
      const jobs = await db.select().from(commentaryJobsTable)
        .where(eq(commentaryJobsTable.uploadId, upload.id));
      if (jobs.some(job => job.paidAt !== null || (job.status !== "awaiting_payment" && job.status !== "awaiting_signup"))) continue;
      if (jobs.length) {
        for (const job of jobs) await deleteOwnedJobMedia(job.id, upload.ownerId, root, cutoff);
        continue;
      }
      await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(commentaryUploadsTable)
          .where(eq(commentaryUploadsTable.id, upload.id)).for("update");
        if (!locked || !isGuestUserId(locked.ownerId) || !(locked.createdAt < cutoff)) return;
        const [anyJob] = await tx.select({ id: commentaryJobsTable.id }).from(commentaryJobsTable)
          .where(eq(commentaryJobsTable.uploadId, upload.id)).limit(1);
        if (anyJob) return;
        if (locked.sourceObjectPath) await deletePrivateObject(locked.sourceObjectPath);
        await deleteLocal(locked.sourcePath);
        await tx.delete(commentaryUploadsTable).where(eq(commentaryUploadsTable.id, upload.id));
      });
    } catch (error) {
      logger.warn({ errorName: name(error) }, "Unpaid guest upload removal will be retried");
    }
  }
  try {
    await db.execute(sql`
      DELETE FROM users AS u
      WHERE u.id LIKE 'guest\\_%'
        AND u.created_at < ${retentionCutoff(now)}
        AND NOT EXISTS (SELECT 1 FROM commentary_uploads AS cu WHERE cu.owner_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM commentary_jobs AS cj WHERE cj.owner_id = u.id)
        AND NOT EXISTS (SELECT 1 FROM commentary_upload_intents AS ci WHERE ci.owner_id = u.id)`);
  } catch (error) {
    logger.warn({ errorName: name(error) }, "Empty guest identity removal will be retried");
  }
}
