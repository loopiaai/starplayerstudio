// Free first clip over the real API routes and the development database.
// Clerk, storage, voices and Stripe Checkout are stubbed; no provider is called.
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
const temp = await mkdtemp(path.join(cacheDir, "free-clip-"));

const stubs = {
  "@clerk/express": `export const getAuth = (request) => globalThis.__clerk?.(request) ?? { userId: null };
    export const clerkClient = { users: { getUser: async (id) => globalThis.__clerkUser?.(id) ?? { emailAddresses: [], primaryEmailAddressId: null } } };`,
  commentaryStorage: `import { writeFile } from "node:fs/promises";
    export const createPrivateUploadUrl = async () => ({ uploadURL: "https://storage.example/put", objectPath: "/objects/uploads/" + Math.random() });
    export const deletePrivateObject = async () => {};
    export const downloadPrivateObject = async (_p, dest, size) => { await writeFile(dest, Buffer.alloc(size)); };
    export const getPrivateObjectMetadata = async () => ({ size: 1000, contentType: "video/mp4" });
    export const uploadLocalFileToPrivateStorage = async () => "/objects/sources/x.mp4";`,
  commentaryAi: `export const listAvailableVoices = async () => [{ voiceId: "v1", name: "Voice", category: "premade", previewUrl: null, languages: ["en"], previewUrls: {} }];`,
  commentaryPipeline: `export const getMatchdayDataRoot = () => globalThis.__root;`,
  servePrivateMedia: `export const sendPrivateObject = async (_q, res) => { res.status(200).send("video"); };`,
  mediaTools: `export const probeVideo = async () => ({ durationSeconds: 15, width: 1080, height: 1920, frameRate: 30, hasAudio: true });`,
  commentaryPayments: `export const createOrReuseCommentaryCheckout = async (job) => {
      (globalThis.__checkouts ??= []).push(job.id);
      return { session: { id: "cs_" + job.id, livemode: false }, checkoutUrl: "https://checkout.example/" + job.id };
    };`,
  stripeClient: `export const getUncachableStripeClient = async () => ({}); export const getStripeSync = async () => ({});`,
};
const plugin = {
  name: "stubs-and-externals",
  setup(b) {
    b.onResolve({ filter: /^@clerk\/express$/ }, () => ({ path: "@clerk/express", namespace: "stub" }));
    b.onResolve({ filter: /\/(commentaryStorage|commentaryAi|commentaryPipeline|servePrivateMedia|mediaTools|commentaryPayments|stripeClient)$/ },
      (args) => ({ path: path.basename(args.path), namespace: "stub" }));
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
    routes: path.resolve(import.meta.dirname, "../src/routes/commentary.ts"),
    db: path.resolve(import.meta.dirname, "dbEntry.ts"),
  },
  outdir: temp, bundle: true, splitting: true, platform: "node", format: "esm",
  plugins: [plugin], logLevel: "error",
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
globalThis.__root = path.join(temp, "root");
const { default: router } = await import(pathToFileURL(path.join(temp, "routes.js")));
const { pool } = await import(pathToFileURL(path.join(temp, "db.js")));
const express = requireFromServer("express");

const app = express();
app.use(express.json());
app.use((request, _response, next) => { request.log = { info() {}, warn() {}, error(obj, msg) { if (process.env.DEBUG_ROUTES) console.error("ROUTE-ERROR", JSON.stringify(obj), msg); } }; next(); });
app.use("/api", router);
const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}/api`;

const owners = new Set();
after(async () => {
  const ids = [...owners];
  if (ids.length) {
    await pool.query("DELETE FROM free_clip_grants WHERE account_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM commentary_jobs WHERE owner_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM commentary_upload_intents WHERE owner_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM commentary_uploads WHERE owner_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
  }
  server.close();
  await pool.end();
  await rm(temp, { recursive: true, force: true });
});

globalThis.__clerk = () => ({ userId: null });
const call = async (method, url, { cookie, body, forwardedFor } = {}) => {
  const response = await fetch(base + url, {
    method, headers: { origin: "https://starplayer.test", ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}),
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  let json = null;
  try { json = await response.json(); } catch { /* not json */ }
  return { status: response.status, json, setCookie };
};
const startGuest = async () => {
  const result = await call("POST", "/commentary-jobs/uploads/request", { body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" } });
  const cookie = result.setCookie.find(c => c.startsWith("sps_guest="))?.split(";")[0];
  return { result, cookie };
};
async function insertClip(ownerId) {
  owners.add(ownerId);
  const { rows: [upload] } = await pool.query(
    `INSERT INTO commentary_uploads (owner_id, file_name, mime_type, size_bytes, duration_seconds, width, height, frame_rate)
     VALUES ($1, 'clip.mp4', 'video/mp4', 1000, 15, 1080, 1920, 30) RETURNING id`, [ownerId]);
  const { rows: [job] } = await pool.query(
    `INSERT INTO commentary_jobs (owner_id, upload_id, personality, voice_id, voice_name, status, stage, paid_at, result_object_path)
     VALUES ($1, $2, 'epic', 'v1', 'Voice', 'completed', 'done', NOW(), '/objects/rendered/x.mp4') RETURNING id`, [ownerId, upload.id]);
  return job.id;
}

const { createHash } = await import("node:crypto");
const idOf = (cookie) => "guest_" + createHash("sha256").update(cookie.split("=")[1]).digest("hex").slice(0, 48);
process.env.FREE_CLIP_LAUNCH_AT = "2020-01-01T00:00:00Z";
process.env.REPLIT_DOMAINS = "starplayer.test"; // checkout opens only for the site's own origin, as in a browser
process.env.FREE_CLIP_DAILY_CAP = "300";

async function signIn(accountId, email, { verified = true, clerkCreatedAt = Date.now() } = {}) {
  owners.add(accountId);
  globalThis.__clerk = () => ({ userId: "clerk_" + accountId, sessionClaims: { userId: accountId } });
  globalThis.__clerkUser = () => ({ primaryEmailAddressId: "e1", createdAt: clerkCreatedAt,
    emailAddresses: [{ id: "e1", emailAddress: email, verification: { status: verified ? "verified" : "unverified" } }] });
}
function signOut() { globalThis.__clerk = () => ({ userId: null }); globalThis.__clerkUser = undefined; }

async function guestClip() {
  signOut();
  const guest = await startGuest();
  const guestId = idOf(guest.cookie);
  owners.add(guestId);
  const uploadId = guest.result.json.uploadId;
  const done = await call("POST", `/commentary-jobs/uploads/${uploadId}/complete`, { cookie: guest.cookie });
  assert.equal(done.status, 201, JSON.stringify(done.json));
  const created = await call("POST", "/commentary-jobs", { cookie: guest.cookie, body: {
    uploadId, language: "en", personality: "epic", voiceId: "v1", focusMode: "team", teamName: "Rangers", rightsConfirmed: true } });
  return { guest, uploadId, created };
}
const jobRow = async (id) => (await pool.query("SELECT owner_id, status, paid_at, stripe_checkout_session_id FROM commentary_jobs WHERE id = $1", [id])).rows[0];
const grantsFor = async (accountId) => (await pool.query("SELECT * FROM free_clip_grants WHERE account_id = $1", [accountId])).rows;

test("signed-out: Create waits for sign-up; nothing is queued and no checkout or AI work starts", async () => {
  globalThis.__checkouts = [];
  const { created } = await guestClip();
  assert(created.status < 300, JSON.stringify(created.json));
  assert.equal(created.json.job.status, "awaiting_signup");
  assert.equal(created.json.checkoutUrl, null);
  const row = await jobRow(created.json.job.id);
  assert.equal(row.status, "awaiting_signup");
  assert.equal(row.paid_at, null, "not cleared to process");
  assert.deepEqual(globalThis.__checkouts, [], "no Stripe checkout");
  const start = await call("POST", `/commentary-jobs/${created.json.job.id}/start`, { cookie: undefined });
  assert(start.status === 401 || start.status === 404, "cannot start without an account");
});

test("signing up claims the clip, reserves exactly one free clip and queues one job", async () => {
  const { guest, created } = await guestClip();
  const jobId = created.json.job.id;
  const accountId = `acct_${randomUUID()}`;
  const local = `sam${randomUUID().slice(0, 8)}`;
  await signIn(accountId, `${local.slice(0, 3)}.${local.slice(3)}+club@Gmail.com`);
  try {
    const start = await call("POST", `/commentary-jobs/${jobId}/start`, { cookie: guest.cookie });
    assert.equal(start.status, 200, JSON.stringify(start.json));
    assert.equal(start.json.checkoutUrl, null, "free: no checkout");
    const row = await jobRow(jobId);
    assert.equal(row.owner_id, accountId, "claimed into the account");
    assert.equal(row.status, "queued", "cleared to process once");
    assert(row.paid_at);
    assert.equal((await grantsFor(accountId)).length, 1);
    // Refresh / repeated start / parallel tabs: still one job, one grant, still queued.
    const again = await Promise.all([1, 2, 3].map(() => call("POST", `/commentary-jobs/${jobId}/start`)));
    for (const r of again) assert.equal(r.status, 200);
    assert.equal((await grantsFor(accountId)).length, 1);
    assert.equal((await jobRow(jobId)).status, "queued");
    const jobs = (await pool.query("SELECT count(*)::int AS n FROM commentary_jobs WHERE owner_id = $1", [accountId])).rows[0].n;
    assert.equal(jobs, 1, "no duplicate job");
  } finally { signOut(); }
});

test("the second clip for that account goes to the £2.49 checkout; nothing starts before payment", async () => {
  const accountId = `acct_${randomUUID()}`;
  const first = await guestClip();
  await signIn(accountId, `second.${randomUUID()}@example.com`);
  await call("POST", `/commentary-jobs/${first.created.json.job.id}/start`, { cookie: first.guest.cookie });
  globalThis.__checkouts = [];
  // Signed in now: upload and create another clip.
  const upload = await call("POST", "/commentary-jobs/uploads/request", { body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" } });
  const uploadId = upload.json.uploadId;
  assert.equal((await call("POST", `/commentary-jobs/uploads/${uploadId}/complete`)).status, 201);
  const second = await call("POST", "/commentary-jobs", { body: {
    uploadId, language: "en", personality: "epic", voiceId: "v1", focusMode: "team", teamName: "Rangers", rightsConfirmed: true } });
  signOut();
  assert(second.status < 300, JSON.stringify(second.json));
  assert.match(second.json.checkoutUrl, /^https:\/\/checkout\.example\//, "paid checkout");
  const row = await jobRow(second.json.job.id);
  assert.equal(row.status, "awaiting_payment");
  assert.equal(row.paid_at, null, "not processing before payment");
  assert.equal((await grantsFor(accountId)).length, 1, "still one free clip");
});

test("parallel tabs racing to start two different clips use at most one free clip", async () => {
  const accountId = `acct_${randomUUID()}`;
  const a = await guestClip();
  const b = await guestClip();
  // Move b to the same guest browser identity is not possible; sign in on each cookie in parallel.
  await signIn(accountId, `race.${randomUUID()}@example.com`);
  try {
    const [ra, rb] = await Promise.all([
      call("POST", `/commentary-jobs/${a.created.json.job.id}/start`, { cookie: a.guest.cookie }),
      call("POST", `/commentary-jobs/${b.created.json.job.id}/start`, { cookie: b.guest.cookie }),
    ]);
    assert.equal(ra.status, 200); assert.equal(rb.status, 200);
    const free = [ra, rb].filter(r => r.json.checkoutUrl === null).length;
    const paid = [ra, rb].filter(r => r.json.checkoutUrl).length;
    assert.equal(free, 1, "exactly one free");
    assert.equal(paid, 1, "the other pays");
    assert.equal((await grantsFor(accountId)).length, 1);
  } finally { signOut(); }
});

test("a different account on the same inbox (Gmail dots / +tag) does not get a second free clip", async () => {
  const first = await guestClip();
  const unique = `pat${Date.now()}`;
  await signIn(`acct_${randomUUID()}`, `${unique}@gmail.com`);
  const r1 = await call("POST", `/commentary-jobs/${first.created.json.job.id}/start`, { cookie: first.guest.cookie });
  assert.equal(r1.json.checkoutUrl, null);
  const second = await guestClip();
  await signIn(`acct_${randomUUID()}`, `${unique.slice(0, 2)}.${unique.slice(2)}+again@googlemail.com`);
  const r2 = await call("POST", `/commentary-jobs/${second.created.json.job.id}/start`, { cookie: second.guest.cookie });
  signOut();
  assert(r2.json.checkoutUrl, "same inbox: paid checkout");
});

test("existing accounts (created before the offer) are not silently given a free clip", async () => {
  const clip = await guestClip();
  const accountId = `acct_${randomUUID()}`;
  owners.add(accountId);
  await pool.query("INSERT INTO users (id, created_at) VALUES ($1, '2019-06-01')", [accountId]);
  await signIn(accountId, `old.${randomUUID()}@example.com`);
  const r = await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`, { cookie: clip.guest.cookie });
  signOut();
  assert(r.json.checkoutUrl, "existing account pays");
  assert.equal((await grantsFor(accountId)).length, 0);
});

test("an unverified email never gets the free clip; offer switched off means everyone pays", async () => {
  const clip = await guestClip();
  await signIn(`acct_${randomUUID()}`, `unverified.${randomUUID()}@example.com`, { verified: false });
  const r = await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`, { cookie: clip.guest.cookie });
  assert(r.json.checkoutUrl, "unverified: paid checkout");
  const saved = process.env.FREE_CLIP_LAUNCH_AT;
  delete process.env.FREE_CLIP_LAUNCH_AT;
  try {
    const clip2 = await guestClip();
    await signIn(`acct_${randomUUID()}`, `off.${randomUUID()}@example.com`);
    const r2 = await call("POST", `/commentary-jobs/${clip2.created.json.job.id}/start`, { cookie: clip2.guest.cookie });
    assert(r2.json.checkoutUrl, "offer off: paid checkout");
  } finally { process.env.FREE_CLIP_LAUNCH_AT = saved; signOut(); }
});

test("the daily safety cap sends new users to the paid checkout once reached", async () => {
  const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM free_clip_grants WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'");
  process.env.FREE_CLIP_DAILY_CAP = String(n);
  try {
    const clip = await guestClip();
    await signIn(`acct_${randomUUID()}`, `cap.${randomUUID()}@example.com`);
    const r = await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`, { cookie: clip.guest.cookie });
    assert(r.json.checkoutUrl, "over the cap: paid checkout");
  } finally { process.env.FREE_CLIP_DAILY_CAP = "300"; signOut(); }
});

test("another account cannot see or start someone else's clip by guessing its id", async () => {
  const clip = await guestClip();
  const owner = `acct_${randomUUID()}`;
  await signIn(owner, `owner.${randomUUID()}@example.com`);
  await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`, { cookie: clip.guest.cookie });
  await signIn(`acct_${randomUUID()}`, `snoop.${randomUUID()}@example.com`);
  try {
    assert.equal((await call("GET", `/commentary-jobs/${clip.created.json.job.id}`)).status, 404);
    assert.equal((await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`)).status, 404);
  } finally { signOut(); }
});

test("free-clip status for the button label", async () => {
  signOut();
  assert.deepEqual((await call("GET", "/free-clip")).json, { signedIn: false, freeClipAvailable: true });
  const fresh = `acct_${randomUUID()}`;
  await signIn(fresh, `label.${randomUUID()}@example.com`);
  assert.deepEqual((await call("GET", "/free-clip")).json, { signedIn: true, freeClipAvailable: true });
  signOut();
});

test("a clip that already has a Stripe checkout is never made free (no payable checkout on a free clip)", async () => {
  const clip = await guestClip();
  const jobId = clip.created.json.job.id;
  const accountId = `acct_${randomUUID()}`;
  await signIn(accountId, `held.${randomUUID()}@example.com`);
  try {
    // Simulate a checkout opened earlier for this clip.
    await call("GET", "/free-clip", { cookie: clip.guest.cookie }); // claims the guest clip
    await pool.query("UPDATE commentary_jobs SET status = 'awaiting_payment', stage = 'payment', stripe_checkout_session_id = $2 WHERE id = $1", [jobId, "cs_open_" + jobId]);
    const r = await call("POST", `/commentary-jobs/${jobId}/start`, { cookie: clip.guest.cookie });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert(r.json.checkoutUrl, "keeps the existing paid checkout");
    const row = await jobRow(jobId);
    assert.equal(row.status, "awaiting_payment");
    assert.equal(row.paid_at, null);
    assert.equal((await grantsFor(accountId)).length, 0, "no free grant on a clip with a checkout");
  } finally { signOut(); }
});

test("a temporary Clerk outage is retryable: no checkout, and the free clip is used once Clerk recovers", async () => {
  globalThis.__checkouts = [];
  const clip = await guestClip();
  const jobId = clip.created.json.job.id;
  const accountId = `acct_${randomUUID()}`;
  const email = `outage.${randomUUID()}@example.com`;
  await signIn(accountId, email);
  globalThis.__clerkUser = () => { throw new Error("clerk down"); };
  try {
    const failed = await call("POST", `/commentary-jobs/${jobId}/start`, { cookie: clip.guest.cookie });
    assert.equal(failed.status, 503, JSON.stringify(failed.json));
    assert.match(failed.json.message, /try again/i);
    assert.equal((await jobRow(jobId)).status, "awaiting_signup", "still waiting, not sent to payment");
    assert.deepEqual(globalThis.__checkouts, [], "no checkout during the outage");
    await signIn(accountId, email);
    const ok = await call("POST", `/commentary-jobs/${jobId}/start`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.checkoutUrl, null, "free once Clerk is back");
    assert.equal((await jobRow(jobId)).status, "queued");
  } finally { signOut(); }
});

test("the payment-page button reconsiders the free clip for an eligible account", async () => {
  const clip = await guestClip();
  const jobId = clip.created.json.job.id;
  const accountId = `acct_${randomUUID()}`;
  await signIn(accountId, `paybtn.${randomUUID()}@example.com`);
  try {
    await call("GET", "/free-clip", { cookie: clip.guest.cookie }); // claims the guest clip
    // A clip left waiting for payment with no checkout opened yet.
    await pool.query("UPDATE commentary_jobs SET status = 'awaiting_payment', stage = 'payment' WHERE id = $1", [jobId]);
    const r = await call("POST", `/commentary-jobs/${jobId}/checkout`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.checkoutUrl, null, "free, not checkout");
    assert.equal((await jobRow(jobId)).status, "queued");
    assert.equal((await grantsFor(accountId)).length, 1);
  } finally { signOut(); }
});

test("an old Clerk account is not 'new' just because our local record is new", async () => {
  const clip = await guestClip();
  const accountId = `acct_${randomUUID()}`;
  await signIn(accountId, `oldclerk.${randomUUID()}@example.com`, { clerkCreatedAt: Date.parse("2019-06-01T00:00:00Z") });
  try {
    const r = await call("POST", `/commentary-jobs/${clip.created.json.job.id}/start`, { cookie: clip.guest.cookie });
    assert(r.json.checkoutUrl, "existing Clerk account pays");
    assert.equal((await grantsFor(accountId)).length, 0);
    assert.equal((await call("GET", "/free-clip")).json.freeClipAvailable, false, "wording does not promise free");
  } finally { signOut(); }
});

test("signed-out wording promises a free clip only while the offer is on and under today's cap", async () => {
  signOut();
  assert.equal((await call("GET", "/free-clip")).json.freeClipAvailable, true);
  const saved = process.env.FREE_CLIP_LAUNCH_AT;
  delete process.env.FREE_CLIP_LAUNCH_AT;
  try { assert.equal((await call("GET", "/free-clip")).json.freeClipAvailable, false, "offer off"); }
  finally { process.env.FREE_CLIP_LAUNCH_AT = saved; }
  const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM free_clip_grants WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'");
  process.env.FREE_CLIP_DAILY_CAP = String(n);
  try { assert.equal((await call("GET", "/free-clip")).json.freeClipAvailable, false, "cap reached"); }
  finally { process.env.FREE_CLIP_DAILY_CAP = "300"; }
});
