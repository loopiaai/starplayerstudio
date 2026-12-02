import { clerkClient, getAuth } from "@clerk/express";
import type { Request } from "express";

/**
 * The signed-in user's primary email address, only if Clerk has verified it.
 * Read from Clerk's backend API on the server, never from the browser.
 */
export async function verifiedPrimaryEmail(request: Request): Promise<string | null> {
  const { userId } = getAuth(request);
  if (!userId) return null;
  const user = await clerkClient.users.getUser(userId);
  const primary = user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId);
  return primary?.verification?.status === "verified" ? primary.emailAddress : null;
}
