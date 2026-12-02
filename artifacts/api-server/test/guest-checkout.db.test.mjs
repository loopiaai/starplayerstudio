// Guest checkout: identity, isolation, claiming on sign-up, payment
// verification after a claim, and unpaid-guest cleanup. Uses the development
// database with throwaway rows; Clerk, Stripe and storage are stubbed.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const requireFromServer = createRequire(path.resolve(import.meta.dirname, "../package.json"));
const cacheDir = path.resolve(import.meta.dirname, "../node_modules/.cache");
await mkdir(cacheDir, { recursive: true });
const temp = await mkdtemp(path.join(cacheDir, "guest-checkout-"));

const stubs = {
  "@clerk/express": "export const getAuth = (request) => globalThis.__clerk?.(request) ?? { userId: null };",
  "./stripeClient": `export const getUncachableStripeClient = async () => globalThis.__stripe;
    export const getStripeSync = async () => ({});`,
  "./commentaryStorage": `export const deletePrivateObject = async (p) => { (globalThis.__deleted ??= []).push(p); };
    export const uploadLocalFileToPrivateStorage = async () => "/objects/x.mp4";`,
};
const plugin = {
  name: "stubs-and-externals",
  setup(b) {
    b.onResolve({ filter: /^(@clerk\/express|\.\/stripeClient|\.\/commentaryStorage)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith("node:")) return { path: args.path, external: true };
      if (args.path.startsWith("@workspace/")) return undefined;
      try { requireFromServer.resolve(args.path); return { path: args.path, external: true }; } catch { return undefined; }
    });
  },
};
await build({
  entryPoints: {
    auth: path.resolve(import.meta.dirname, "../src/middlewares/requireAuth.ts"),
    claim: path.resolve(import.meta.dirname, "../src/lib/guestClaim.ts"),
    lifecycle: path.resolve(import.meta.dirname, "../src/lib/commentaryMediaLifecycle.ts"),
    payments: path.resolve(import.meta.dirname, "../src/lib/commentaryPayments.ts"),
    session: path.resolve(import.meta.dirname, "../src/lib/guestSession.ts"),
    db: path.resolve(import.meta.dirname, "dbEntry.ts"),
  },
  outdir: temp, bundle: true, splitting: true, platform: "node", format: "esm",
  plugins: [plugin], logLevel: "error",
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
const load = (name) => import(pathToFileURL(path.join(temp, `${name}.js`)));
const { resolveOwner } = await load("auth");
const { claimGuestClips } = await load("claim");
const { cleanupAbandonedGuestMedia, deleteOwnedJobMedia } = await load("lifecycle");
const { isVerifiedPaidCommentaryCheckout } = await load("payments");
const { guestUserId } = await load("session");
const { pool } = await load("db");

const created = { users: new Set() };
after(async () => {
  const ids = [...created.users];
  if (ids.length) {
    await pool.query("DELETE FROM commentary_jobs WHERE owner_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM commentary_uploads WHERE owner_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
  }
  await pool.end();
  await rm(temp, { recursive: true, force: true });
});

/** Run the middleware like Express would and capture the outcome. */
async function run(mode, { cookie, account, https = true } = {}) {
  globalThis.__clerk = () => account ? { userId: "clerk_" + account, sessionClaims: { userId: account } } : { userId: null };
  const request = { headers: { ...(cookie ? { cookie } : {}), ...(https ? { "x-forwarded-proto": "https" } : {}) }, secure: false };
  const cookies = [];
  const response = { statusCode: 200, body: null,
    append(name, value) { if (name === "Set-Cookie") cookies.push(value); },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
  let nextCalled = false;
  await resolveOwner(mode)(request, response, (error) => { if (error) throw error; nextCalled = true; });
  if (request.dbUser) created.users.add(request.dbUser.id);
  return { request, response, cookies, nextCalled };
}
const cookieValue = (setCookie) => setCookie.split(";")[0];
async function account() {
  const id = `acct_${randomUUID()}`;
  created.users.add(id);
  // Signing in always creates the account row first (resolveAccount).
  await pool.query("INSERT INTO users (id) VALUES ($1)", [id]);
  return id;
}
async function insertClip(ownerId, { hoursOld = 0, status = "awaiting_payment", paid = false, session = null, withJob = true } = {}) {
  created.users.add(ownerId);
  await pool.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING", [ownerId]);
  const { rows: [upload] } = await pool.query(
    `INSERT INTO commentary_uploads (owner_id, file_name, mime_type, size_bytes, duration_seconds, width, height, frame_rate, created_at)
     VALUES ($1, 'clip.mp4', 'video/mp4', 1000, 15, 1080, 1920, 30, NOW() - make_interval(hours => $2)) RETURNING id`,
    [ownerId, hoursOld]);
  if (!withJob) return { uploadId: upload.id };
  const { rows: [job] } = await pool.query(
    `INSERT INTO commentary_jobs (owner_id, upload_id, personality, voice_id, voice_name, status, stage, paid_at, stripe_checkout_session_id, created_at)
     VALUES ($1, $2, 'epic', 'v', 'Voice', $3, $3, $4, $5, NOW() - make_interval(hours => $6)) RETURNING id`,
    [ownerId, upload.id, status, paid ? new Date() : null, session, hoursOld]);
  return { uploadId: upload.id, jobId: job.id };
}
const owner = async (table, id) => (await pool.query(`SELECT owner_id FROM ${table} WHERE id = $1`, [id])).rows[0]?.owner_id;
const exists = async (table, id) => (await pool.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount === 1;

// ---------------------------------------------------------------- identity

test("a signed-out visitor can browse with no identity created", async () => {
  const result = await run("optional");
  assert.equal(result.nextCalled, true);
  assert.equal(result.request.dbUser, undefined);
  assert.deepEqual(result.cookies, []);
});

test("starting an upload creates a guest identity in a secure HttpOnly, SameSite=Lax cookie", async () => {
  const result = await run("create");
  assert.equal(result.request.ownerKind, "guest");
  assert.match(result.request.dbUser.id, /^guest_[0-9a-f]{48}$/);
  const cookie = result.cookies[0];
  assert.match(cookie, /^sps_guest=[A-Za-z0-9_-]{43}; /);
  for (const flag of ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=604800", "Secure"]) assert(cookie.includes(flag), flag);
  assert(!cookie.includes("SameSite=Strict"), "Strict would drop the cookie on the way back from Stripe");
  // The cookie holds a secret, never the owner id.
  assert(!cookie.includes(result.request.dbUser.id));
});

test("the same browser stays the same guest across requests (refresh / coming back)", async () => {
  const first = await run("create");
  const again = await run("required", { cookie: cookieValue(first.cookies[0]) });
  assert.equal(again.request.dbUser.id, first.request.dbUser.id);
});

test("two browsers are two different guests; a forged or unknown cookie gets nothing", async () => {
  const a = await run("create");
  const b = await run("create");
  assert.notEqual(a.request.dbUser.id, b.request.dbUser.id);
  const forged = await run("required", { cookie: "sps_guest=" + "A".repeat(43) });
  assert.equal(forged.response.statusCode, 401);
  const malformed = await run("required", { cookie: "sps_guest=guest_123" });
  assert.equal(malformed.response.statusCode, 401);
});

// ---------------------------------------------------------------- claiming

test("signing up attaches only this browser's guest clips, mid-render, without changing the job", async () => {
  const guest = await run("create");
  const guestId = guest.request.dbUser.id;
  const rendering = await insertClip(guestId, { status: "processing", paid: true });
  const other = await run("create");
  const othersClip = await insertClip(other.request.dbUser.id, { status: "processing", paid: true });
  const accountId = await account();

  const signedIn = await run("required", { cookie: cookieValue(guest.cookies[0]), account: accountId });
  assert.equal(signedIn.request.ownerKind, "account");
  assert.equal(signedIn.request.dbUser.id, accountId);
  assert.equal(await owner("commentary_jobs", rendering.jobId), accountId);
  assert.equal(await owner("commentary_uploads", rendering.uploadId), accountId);
  const { rows: [job] } = await pool.query("SELECT status, paid_at FROM commentary_jobs WHERE id = $1", [rendering.jobId]);
  assert.equal(job.status, "processing", "the render is not paused or restarted");
  assert(job.paid_at);
  assert(signedIn.cookies.some(c => c.startsWith("sps_guest=;") && c.includes("Max-Age=0")), "guest cookie cleared after claim");
  // Another guest's clip is untouched.
  assert.equal(await owner("commentary_jobs", othersClip.jobId), other.request.dbUser.id);
});

test("claiming twice (two tabs) is harmless and never duplicates", async () => {
  const guest = await run("create");
  const clip = await insertClip(guest.request.dbUser.id, { status: "queued", paid: true });
  const accountId = await account();
  const [first, second] = await Promise.all([
    claimGuestClips(guest.request.dbUser.id, accountId),
    claimGuestClips(guest.request.dbUser.id, accountId),
  ]);
  assert.equal(first + second, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM commentary_jobs WHERE upload_id = $1", [clip.uploadId])).rows[0].n, 1);
});

test("a claim can never move clips into a guest or from an account", async () => {
  const a = await run("create");
  const b = await run("create");
  const clip = await insertClip(a.request.dbUser.id);
  assert.equal(await claimGuestClips(a.request.dbUser.id, b.request.dbUser.id), 0);
  const accountId = await account();
  assert.equal(await claimGuestClips(accountId, accountId), 0);
  assert.equal(await owner("commentary_jobs", clip.jobId), a.request.dbUser.id);
});

// ------------------------------------------------- payment after a claim

test("payment made as a guest still verifies after the clip moved to the new account", () => {
  const base = {
    jobId: "job_1", uploadId: "upload_1", checkoutSessionId: "cs_1", sessionId: "cs_1", expectedLivemode: true,
    status: "complete", paymentStatus: "paid", mode: "payment", amountTotal: 249, currency: "gbp", livemode: true,
  };
  const guestId = guestUserId("A".repeat(43));
  const metadata = { job_id: "job_1", upload_id: "upload_1", owner_id: guestId, price_lookup_key: "star_player_commentary_249_gbp" };
  assert.equal(isVerifiedPaidCommentaryCheckout({ ...base, ownerId: guestId, metadata }), true, "as a guest");
  assert.equal(isVerifiedPaidCommentaryCheckout({ ...base, ownerId: "acct_new", metadata }), true, "after the claim");
  assert.equal(isVerifiedPaidCommentaryCheckout({ ...base, ownerId: "acct_new",
    metadata: { ...metadata, owner_id: "acct_someone_else" } }), false, "an account checkout must still match its owner");
  assert.equal(isVerifiedPaidCommentaryCheckout({ ...base, ownerId: "acct_new",
    metadata: { ...metadata, job_id: "job_2" } }), false, "the checkout must be for this exact clip");
});

// ---------------------------------------------------------------- cleanup

test("unpaid guest uploads go after 24h; paid, processing, recent and account clips are never touched", async () => {
  globalThis.__stripe = { checkout: { sessions: {
    retrieve: async (id) => ({ id, status: id === "cs_paid_confirming" ? "complete" : "expired",
      payment_status: id === "cs_paid_confirming" ? "paid" : "unpaid" }),
    expire: async () => ({}),
  } } };
  const g = (await run("create")).request.dbUser.id;
  const stale = await insertClip(g, { hoursOld: 25 });
  const staleNoJob = await insertClip(g, { hoursOld: 25, withJob: false });
  const recent = await insertClip(g, { hoursOld: 23 });
  const paidProcessing = await insertClip(g, { hoursOld: 25, status: "processing", paid: true });
  const queued = await insertClip(g, { hoursOld: 25, status: "queued", paid: true });
  const confirming = await insertClip(g, { hoursOld: 25, session: "cs_paid_confirming" });
  const acct = await account();
  const accountUnpaid = await insertClip(acct, { hoursOld: 25 });

  await cleanupAbandonedGuestMedia(path.join(temp, "root"));

  assert.equal(await exists("commentary_uploads", stale.uploadId), false, "stale unpaid guest clip removed");
  assert.equal(await exists("commentary_uploads", staleNoJob.uploadId), false, "stale guest upload with no order removed");
  assert.equal(await exists("commentary_jobs", recent.jobId), true, "under 24h kept");
  assert.equal(await exists("commentary_jobs", paidProcessing.jobId), true, "processing kept");
  assert.equal(await exists("commentary_jobs", queued.jobId), true, "paid kept");
  assert.equal(await exists("commentary_jobs", confirming.jobId), true, "payment confirming kept");
  assert.equal(await exists("commentary_jobs", accountUnpaid.jobId), true, "account clips follow the normal 7-day rule");
});

test("empty guest identities are removed after the retention period, not before", async () => {
  const old = `guest_${randomUUID().replace(/-/g, "")}`;
  const young = `guest_${randomUUID().replace(/-/g, "")}`;
  created.users.add(old); created.users.add(young);
  await pool.query("INSERT INTO users (id, created_at) VALUES ($1, NOW() - interval '8 days'), ($2, NOW() - interval '1 day')", [old, young]);
  await cleanupAbandonedGuestMedia(path.join(temp, "root"));
  assert.equal(await exists("users", old), false);
  assert.equal(await exists("users", young), true);
});

test("payment landing during cleanup: the newly paid clip is kept (re-checked under the lock)", async () => {
  globalThis.__stripe = { checkout: { sessions: { retrieve: async (id) => ({ id, status: "expired", payment_status: "unpaid" }), expire: async () => ({}) } } };
  const g = (await run("create")).request.dbUser.id;
  const clip = await insertClip(g, { hoursOld: 25 });
  // Payment's queue update holds the job row lock but has not committed yet.
  const payment = await pool.connect();
  await payment.query("BEGIN");
  await payment.query("UPDATE commentary_jobs SET status = 'queued', stage = 'queued', paid_at = NOW() WHERE id = $1", [clip.jobId]);
  // Cleanup's first look still sees "awaiting payment"; its locked re-check waits for the payment.
  const cleanup = cleanupAbandonedGuestMedia(path.join(temp, "root"));
  await new Promise(resolve => setTimeout(resolve, 300));
  await payment.query("COMMIT");
  payment.release();
  await cleanup;
  assert.equal(await exists("commentary_jobs", clip.jobId), true, "paid clip kept");
  assert.equal(await exists("commentary_uploads", clip.uploadId), true);
});

test("scheduled cleanup refuses a clip that was paid or claimed since its first look; customer deletion is unchanged", async () => {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const g = (await run("create")).request.dbUser.id;
  const paid = await insertClip(g, { hoursOld: 25, status: "queued", paid: true });
  assert.equal(await deleteOwnedJobMedia(paid.jobId, g, path.join(temp, "root"), cutoff), "kept");
  const recent = await insertClip(g, { hoursOld: 1 });
  assert.equal(await deleteOwnedJobMedia(recent.jobId, g, path.join(temp, "root"), cutoff), "kept");
  // A customer deleting their own unpaid clip is still allowed, as before.
  assert.equal(await deleteOwnedJobMedia(recent.jobId, g, path.join(temp, "root")), "deleted");
});

test("a guest clip abandoned at the sign-up step is cleaned up after 24h like any unpaid clip", async () => {
  const g = (await run("create")).request.dbUser.id;
  const stale = await insertClip(g, { hoursOld: 25, status: "awaiting_signup" });
  const fresh = await insertClip(g, { hoursOld: 2, status: "awaiting_signup" });
  await cleanupAbandonedGuestMedia(path.join(temp, "root"));
  assert.equal(await exists("commentary_uploads", stale.uploadId), false);
  assert.equal(await exists("commentary_jobs", fresh.jobId), true);
});
