import { clerkClient, getAuth } from "@clerk/express";
import type { Request } from "express";

export type ClerkAccountFacts = {
  /** Primary email, only if Clerk has verified it. */
  verifiedEmail: string | null;
  /** When the Clerk account itself was created (not our local copy of it). */
  createdAt: Date;
};

/**
 * Trusted facts about the signed-in account, read from Clerk's backend API on
 * the server, never from the browser. Throws if Clerk can't be reached, so a
 * temporary outage is retried rather than treated as "not eligible".
 */
export async function clerkAccountFacts(request: Request): Promise<ClerkAccountFacts> {
  const { userId } = getAuth(request);
  if (!userId) throw new Error("CLERK_ACCOUNT_UNAVAILABLE");
  const user = await clerkClient.users.getUser(userId);
  const primary = user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId);
  const createdAt = new Date(user.createdAt);
  if (Number.isNaN(createdAt.getTime())) throw new Error("CLERK_ACCOUNT_UNAVAILABLE");
  return {
    verifiedEmail: primary?.verification?.status === "verified" ? primary.emailAddress : null,
    createdAt,
  };
}
