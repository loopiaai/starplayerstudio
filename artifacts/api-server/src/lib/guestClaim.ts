import { commentaryJobsTable, commentaryUploadIntentsTable, commentaryUploadsTable, db } from "@workspace/db";
import { eq } from "drizzle-orm";
import { isGuestUserId } from "./guestSession";

/**
 * Move every upload and clip owned by this guest to the signed-in account,
 * in one transaction. Callers must have verified BOTH the Clerk session (the
 * account id) and this browser's guest cookie (the guest id is derived from
 * its secret), so a user can only ever claim their own browser's guest clips.
 * A clip that is rendering keeps rendering: the worker never filters by owner.
 * The emptied guest row is left for the scheduled cleanup (deleting it here
 * could cascade onto an upload another tab starts at the same moment).
 */
export async function claimGuestClips(guestId: string, accountId: string): Promise<number> {
  if (!isGuestUserId(guestId) || isGuestUserId(accountId) || guestId === accountId) return 0;
  return db.transaction(async (tx) => {
    await tx.update(commentaryUploadIntentsTable).set({ ownerId: accountId })
      .where(eq(commentaryUploadIntentsTable.ownerId, guestId));
    await tx.update(commentaryUploadsTable).set({ ownerId: accountId })
      .where(eq(commentaryUploadsTable.ownerId, guestId));
    const moved = await tx.update(commentaryJobsTable).set({ ownerId: accountId, updatedAt: new Date() })
      .where(eq(commentaryJobsTable.ownerId, guestId))
      .returning({ id: commentaryJobsTable.id });
    return moved.length;
  });
}
