import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";

/**
 * Guest identity for visitors who make a clip without an account.
 *
 * The browser holds only a random secret in an HttpOnly cookie. The guest's
 * user id is derived from that secret on the server (a hash), so nothing the
 * browser can read or edit names an owner, and the secret itself is never
 * stored. SameSite=Lax (not Strict) so the cookie is sent when the customer
 * returns from Stripe Checkout, which is a cross-site top-level navigation.
 */
export const GUEST_COOKIE = "sps_guest";
/** Same as the media retention period the uploader discloses. */
export const GUEST_TTL_SECONDS = 7 * 24 * 60 * 60;
const GUEST_PREFIX = "guest_";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function newGuestToken(): string {
  return randomBytes(32).toString("base64url");
}

export function guestUserId(token: string): string {
  return GUEST_PREFIX + createHash("sha256").update(token).digest("hex").slice(0, 48);
}

export function isGuestUserId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(GUEST_PREFIX);
}

export function readGuestToken(request: Request): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== GUEST_COOKIE) continue;
    const value = decodeURIComponent(part.slice(index + 1).trim());
    return TOKEN_PATTERN.test(value) ? value : null;
  }
  return null;
}

function secureRequest(request: Request): boolean {
  const forwarded = request.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0]?.trim();
  return request.secure || proto === "https";
}

export function setGuestCookie(request: Request, response: Response, token: string): void {
  response.append("Set-Cookie", [
    `${GUEST_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${GUEST_TTL_SECONDS}`,
    ...(secureRequest(request) ? ["Secure"] : []),
  ].join("; "));
}

export function clearGuestCookie(request: Request, response: Response): void {
  response.append("Set-Cookie", [
    `${GUEST_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    ...(secureRequest(request) ? ["Secure"] : []),
  ].join("; "));
}

/**
 * Client address for abuse limits only (never an identity).
 *
 * Default: the FIRST X-Forwarded-For entry, the same rule the existing Clerk
 * proxy middleware uses, so customers behind the hosting load balancer are
 * never lumped together as one shared proxy address. A client can forge that
 * entry, but only to dodge the per-address limit; the global guest-creation
 * ceiling still protects the database.
 *
 * Stricter option once the host's header shape is confirmed: set
 * TRUSTED_FORWARDED_ENTRIES to the number of entries at the END of the header
 * written by trusted infrastructure, counting the client entry (e.g. 2 for a
 * load balancer that appends "client, balancer"). The client is then taken
 * from that position, which a client cannot forge.
 */
export function clientAddress(request: Request, trustedEntries = Number(process.env.TRUSTED_FORWARDED_ENTRIES ?? 0)): string {
  const forwarded = request.headers["x-forwarded-for"];
  const list = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "")
    .split(",").map((entry) => entry.trim()).filter(Boolean);
  if (Number.isInteger(trustedEntries) && trustedEntries >= 1 && list.length >= trustedEntries) {
    return list[list.length - trustedEntries];
  }
  return list[0] ?? request.socket?.remoteAddress ?? "unknown";
}

/** Small in-memory sliding-window limiter for abuse control (per process). */
export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    allow(key: string, now = Date.now()): boolean {
      const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(now);
      hits.set(key, recent);
      if (hits.size > 10_000) {
        for (const [entry, times] of hits) {
          if (!times.some((time) => now - time < windowMs)) hits.delete(entry);
        }
      }
      return true;
    },
  };
}

/**
 * Abuse limits for starting a clip, checked BEFORE any guest identity or row
 * is created, so refused requests never write to the database.
 */
export const uploadsPerAddress = createRateLimiter(30, 60 * 60 * 1000);
export const newGuestsPerAddress = createRateLimiter(20, 60 * 60 * 1000);
/** Process-wide ceiling on new guest identities: protects the database even if addresses are forged. */
export const newGuestsOverall = createRateLimiter(1000, 60 * 60 * 1000);
