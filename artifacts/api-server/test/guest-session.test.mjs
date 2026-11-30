import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "guest-session-"));
after(() => rm(temp, { recursive: true, force: true }));
await build({ entryPoints: [path.resolve(import.meta.dirname, "../src/lib/guestSession.ts")],
  outdir: temp, bundle: true, platform: "node", format: "esm", packages: "external" });
const { clientAddress, createRateLimiter, readGuestToken, guestUserId } = await import(pathToFileURL(path.join(temp, "guestSession.js")));
const req = (xff, remote = "10.9.9.9") => ({ headers: xff === undefined ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: remote } });

test("client address defaults to the first forwarded entry (same rule as the Clerk proxy middleware)", () => {
  assert.equal(clientAddress(req("203.0.113.5, 10.0.0.1"), 0), "203.0.113.5");
  assert.equal(clientAddress(req("203.0.113.5"), 0), "203.0.113.5");
  assert.equal(clientAddress(req(undefined), 0), "10.9.9.9");
});

test("TRUSTED_FORWARDED_ENTRIES takes the client from the trusted end, which a client cannot forge", () => {
  assert.equal(clientAddress(req("6.6.6.6, 203.0.113.5, 10.0.0.1"), 2), "203.0.113.5");
  assert.equal(clientAddress(req("203.0.113.5, 10.0.0.1"), 2), "203.0.113.5");
  assert.equal(clientAddress(req("203.0.113.5"), 2), "203.0.113.5", "too few entries: falls back to the first");
});

test("rate limiter allows up to the limit within the window, then refuses", () => {
  const limiter = createRateLimiter(3, 1000);
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow("k", 0)), [true, true, true, false]);
  assert.equal(limiter.allow("k", 1001), true, "window slides");
  assert.equal(limiter.allow("other", 0), true, "keys are independent");
});

test("only a well-formed guest secret is read from the cookie, and owner ids are derived from it", () => {
  const token = "A".repeat(43);
  assert.equal(readGuestToken({ headers: { cookie: `x=1; sps_guest=${token}` } }), token);
  assert.equal(readGuestToken({ headers: { cookie: "sps_guest=guest_123" } }), null);
  assert.match(guestUserId(token), /^guest_[0-9a-f]{48}$/);
  assert.notEqual(guestUserId(token), guestUserId("B".repeat(43)));
});
