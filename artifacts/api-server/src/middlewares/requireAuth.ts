import { getAuth } from "@clerk/express";
import { db, usersTable, type User } from "@workspace/db";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  clearGuestCookie, clientAddress, guestUserId, isGuestUserId, newGuestToken, newGuestsOverall, newGuestsPerAddress,
  readGuestToken, setGuestCookie, uploadsPerAddress,
} from "../lib/guestSession";
import { claimGuestClips } from "../lib/guestClaim";
import { logger } from "../lib/logger";

declare global {
  namespace Express {
    interface Request {
      dbUser?: User;
      /** "account" = signed-in Clerk user; "guest" = cookie-identified guest. */
      ownerKind?: "account" | "guest";
    }
  }
}

type AccountResult = { user: User } | { status: number; message: string } | null;

/** The signed-in account, or null when the request is signed out. */
async function resolveAccount(request: Request): Promise<AccountResult> {
  const auth = getAuth(request);
  if (!auth.userId) return null;
  // The original ID bridge used claims.sub. Clerk preserves it in userId;
  // auth.userId is a different, Clerk-native ID for migrated accounts.
  const userId = auth.sessionClaims?.userId;
  if (typeof userId !== "string" || !userId || isGuestUserId(userId)) {
    return { status: 403, message: "Your account could not be linked to the studio. Please contact support." };
  }
  let [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) {
    [user] = await db.insert(usersTable).values({ id: userId }).onConflictDoNothing().returning();
    if (!user) {
      [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    }
  }
  if (!user) return { status: 403, message: "Your studio account is unavailable." };
  return { user };
}

async function ensureUserRow(id: string): Promise<User | undefined> {
  let [user] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!user) {
    [user] = await db.insert(usersTable).values({ id }).onConflictDoNothing().returning();
    if (!user) [user] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  }
  return user;
}

async function attachGuestClips(request: Request, response: Response, token: string, accountId: string): Promise<void> {
  try {
    const claimedJobs = await claimGuestClips(guestUserId(token), accountId);
    clearGuestCookie(request, response);
    if (claimedJobs) logger.info({ claimedJobs }, "Guest clips attached to account");
  } catch (error) {
    // Keep the cookie so the next request retries; the clip stays safe.
    logger.warn({ errorName: error instanceof Error ? error.name : "UnknownError" }, "Guest clip attach will be retried");
  }
}

/**
 * Per-address limit on starting uploads, checked before resolveOwner("create")
 * so it applies before any identity or database row is created.
 */
export function limitUploadStarts(request: Request, response: Response, next: NextFunction): void {
  if (!uploadsPerAddress.allow(clientAddress(request))) {
    response.status(429).json({ message: "You've uploaded a lot of clips in a short time. Please wait a little and try again." });
    return;
  }
  next();
}

/** Signed-in account required (used for claiming guest clips). */
export async function requireAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const account = await resolveAccount(request);
  if (!account) {
    response.status(401).json({ message: "Sign in to access your private studio." });
    return;
  }
  if ("status" in account) {
    response.status(account.status).json({ message: account.message });
    return;
  }
  request.dbUser = account.user;
  request.ownerKind = "account";
  next();
}

/**
 * Owner of the request: the signed-in account if there is one, otherwise the
 * guest identified by the HttpOnly cookie. The browser never names an owner.
 *   "required": 401 when there is neither.
 *   "optional": continue without an owner (callers return empty results).
 *   "create":   start a new guest identity (only where a clip is begun).
 */
export function resolveOwner(mode: "required" | "optional" | "create") {
  return async (request: Request, response: Response, next: NextFunction): Promise<void> => {
    try {
      const account = await resolveAccount(request);
      if (account && "status" in account) {
        response.status(account.status).json({ message: account.message });
        return;
      }
      const token = readGuestToken(request);
      if (account) {
        request.dbUser = account.user;
        request.ownerKind = "account";
        // Signed in with this browser's guest cookie still present: attach the
        // guest's clips now, so the very next view of the clip already sees it
        // in the account (no "not found" gap while a separate claim runs).
        if (token) await attachGuestClips(request, response, token, account.user.id);
        next();
        return;
      }
      if (token) {
        const id = guestUserId(token);
        const [user] = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
        // An unknown cookie is never allowed to create its own guest: every
        // new guest is created below, behind the limits, with a secret the
        // server generated itself.
        if (user) {
          request.dbUser = user;
          request.ownerKind = "guest";
          // Keep the guest's access alive while they are actively using it.
          setGuestCookie(request, response, token);
          next();
          return;
        }
      }
      if (mode === "create") {
        // Limits first: a refused request must not create a guest row.
        const address = clientAddress(request);
        if (!newGuestsPerAddress.allow(address) || !newGuestsOverall.allow("all")) {
          response.status(429).json({ message: "Lots of clips are being started right now. Please wait a moment and try again." });
          return;
        }
        // The only place a guest row is ever inserted.
        const fresh = newGuestToken();
        const user = await ensureUserRow(guestUserId(fresh));
        if (!user) {
          response.status(503).json({ message: "We couldn't start your clip just now. Please try again." });
          return;
        }
        setGuestCookie(request, response, fresh);
        request.dbUser = user;
        request.ownerKind = "guest";
        next();
        return;
      }
      if (mode === "optional") {
        next();
        return;
      }
      response.status(401).json({ message: "This clip isn't available in this browser." });
    } catch (error) {
      next(error);
    }
  };
}
