import { getAuth } from "@clerk/express";
import { db, usersTable, type User } from "@workspace/db";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

declare global {
  namespace Express {
    interface Request {
      dbUser?: User;
    }
  }
}

export async function requireAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): Promise<void> {
  const auth = getAuth(request);
  if (!auth.userId) {
    response.status(401).json({ message: "Sign in to access your private studio." });
    return;
  }
  // The original ID bridge used claims.sub. Clerk preserves it in userId;
  // auth.userId is a different, Clerk-native ID for migrated accounts.
  const userId = auth.sessionClaims?.userId;
  if (typeof userId !== "string" || !userId) {
    response.status(403).json({ message: "Your account could not be linked to the studio. Please contact support." });
    return;
  }
  let [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) {
    [user] = await db.insert(usersTable).values({ id: userId }).onConflictDoNothing().returning();
    if (!user) {
      [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    }
  }
  if (!user) {
    response.status(403).json({ message: "Your studio account is unavailable." });
    return;
  }
  request.dbUser = user;
  next();
}
