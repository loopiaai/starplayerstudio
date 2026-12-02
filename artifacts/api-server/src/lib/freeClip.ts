import { commentaryJobsTable, db, freeClipGrantsTable, type User } from "@workspace/db";
import { and, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { isGuestUserId } from "./guestSession";

/**
 * FREE FIRST CLIP.
 *
 * - One free completed clip per NEW account and per verified email address
 *   (normalised so Gmail dots / "+tags" of the same inbox count once).
 * - Only accounts created on or after FREE_CLIP_LAUNCH_AT are eligible, so
 *   existing accounts are never silently given a free clip. If that setting
 *   is missing the offer is OFF and everyone pays (safe default, kill switch).
 * - At most FREE_CLIP_DAILY_CAP (default 300) free clips start per UTC day;
 *   beyond that new users see the normal £2.49 checkout.
 * - Reserving the free clip marks the job cleared to process (paid_at set,
 *   no Stripe payment), so retries, cleanup protection and the worker treat it
 *   exactly like a paid clip. A retry re-runs the same job, never a new grant.
 */

export function freeClipLaunchAt(env = process.env): Date | null {
  const raw = env.FREE_CLIP_LAUNCH_AT?.trim();
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function freeClipDailyCap(env = process.env): number {
  const value = Number(env.FREE_CLIP_DAILY_CAP ?? 300);
  return Number.isInteger(value) && value >= 0 ? value : 300;
}

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/** One key per real inbox: lower-case, "+tag" removed, dots ignored for Gmail. */
export function normaliseEmailKey(email: string): string | null {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  local = local.split("+")[0];
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  if (!local) return null;
  return `${local}@${domain}`;
}

export type FreeClipDecision =
  | { kind: "reserved" }
  | { kind: "already_free" }
  | { kind: "not_eligible"; reason: "offer_off" | "existing_account" | "already_used" | "daily_cap" | "not_startable" };

/**
 * Atomically use this account's free clip for this job and clear it to
 * process. Serialised by a transaction-level advisory lock, so parallel tabs,
 * double clicks and retried callbacks can never reserve more than one, and
 * the daily cap is exact. Idempotent: a job already started free returns
 * "already_free".
 */
export async function reserveFreeClip({
  account, emailKey, jobId, now = new Date(), env = process.env,
}: {
  account: User;
  emailKey: string;
  jobId: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<FreeClipDecision> {
  if (isGuestUserId(account.id)) return { kind: "not_eligible", reason: "not_startable" };
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('star-player-free-clip'))`);

    const existing = await tx.select().from(freeClipGrantsTable)
      .where(or(eq(freeClipGrantsTable.accountId, account.id), eq(freeClipGrantsTable.emailKey, emailKey)));
    if (existing.some(grant => grant.jobId === jobId && grant.accountId === account.id)) return { kind: "already_free" };
    if (existing.length) return { kind: "not_eligible", reason: "already_used" };

    const launch = freeClipLaunchAt(env);
    if (!launch) return { kind: "not_eligible", reason: "offer_off" };
    if (account.createdAt < launch) return { kind: "not_eligible", reason: "existing_account" };

    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(freeClipGrantsTable)
      .where(gte(freeClipGrantsTable.createdAt, dayStart));
    if (count >= freeClipDailyCap(env)) return { kind: "not_eligible", reason: "daily_cap" };

    // Clear the job to process: only this account's own, not-yet-started job.
    const started = await tx.update(commentaryJobsTable)
      .set({ status: "queued", stage: "queued", paidAt: now, updatedAt: now })
      .where(and(
        eq(commentaryJobsTable.id, jobId),
        eq(commentaryJobsTable.ownerId, account.id),
        inArray(commentaryJobsTable.status, ["awaiting_signup", "awaiting_payment"]),
        isNull(commentaryJobsTable.paidAt),
      ))
      .returning({ id: commentaryJobsTable.id });
    if (!started.length) return { kind: "not_eligible", reason: "not_startable" };

    await tx.insert(freeClipGrantsTable).values({ accountId: account.id, emailKey, jobId, createdAt: now });
    return { kind: "reserved" };
  });
}

/** Whether this account could still get a free clip (for the button label). Read-only. */
export async function freeClipAvailable(account: User, emailKey: string | null, env = process.env): Promise<boolean> {
  const launch = freeClipLaunchAt(env);
  if (!launch || isGuestUserId(account.id) || account.createdAt < launch) return false;
  const conditions = [eq(freeClipGrantsTable.accountId, account.id)];
  if (emailKey) conditions.push(eq(freeClipGrantsTable.emailKey, emailKey));
  const [grant] = await db.select({ id: freeClipGrantsTable.id }).from(freeClipGrantsTable)
    .where(or(...conditions)).limit(1);
  return !grant;
}
