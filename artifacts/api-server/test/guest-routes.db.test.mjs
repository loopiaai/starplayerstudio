// The real API routes over HTTP with the development database: a signed-out
// visitor reaches the studio and starts an upload; a guest sees only their
// own clips; a guessed or changed clip id returns nothing. Clerk, storage,
// voices and Stripe are stubbed; no paid provider is called.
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
const temp = await mkdtemp(path.join(cacheDir, "guest-routes-"));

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
  commentaryPayments: `export const createOrReuseCommentaryCheckout = async () => { throw new Error("not in this test"); };`,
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
app.use((request, _response, next) => { request.log = { info() {}, warn() {}, error() {} }; next(); });
app.use("/api", router);
const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}/api`;

const owners = new Set();
after(async () => {
  const ids = [...owners];
  if (ids.length) {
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
    method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}),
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
test("a signed-out visitor loads the studio: voices, empty clip list and summary, no sign-in needed", async () => {
  assert.equal((await call("GET", "/commentary-voices")).status, 200);
  const list = await call("GET", "/commentary-jobs?limit=20");
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.jobs, []);
  assert.equal((await call("GET", "/commentary-jobs/summary")).status, 200);
  assert.deepEqual(list.setCookie, [], "browsing alone creates no identity");
});

test("a signed-out visitor can start an upload, which creates their guest identity", async () => {
  const { result, cookie } = await startGuest();
  assert(result.status < 300, `upload request accepted (got ${result.status}: ${JSON.stringify(result.json)})`);
  assert(cookie, "guest cookie issued");
  const { rows } = await pool.query("SELECT owner_id FROM commentary_upload_intents WHERE owner_id LIKE 'guest\\_%' ORDER BY created_at DESC LIMIT 1");
  owners.add(rows[0].owner_id);
});

test("a guest sees only their own clips; a guessed or changed clip id gets nothing", async () => {
  const a = await startGuest();
  const b = await startGuest();
  const { createHash } = await import("node:crypto");
  const idOf = (cookie) => "guest_" + createHash("sha256").update(cookie.split("=")[1]).digest("hex").slice(0, 48);
  const aId = idOf(a.cookie), bId = idOf(b.cookie);
  owners.add(aId); owners.add(bId);
  const aClip = await insertClip(aId);
  const bClip = await insertClip(bId);

  const own = await call("GET", `/commentary-jobs/${aClip}`, { cookie: a.cookie });
  assert.equal(own.status, 200, "own clip visible");
  assert.equal(own.json.id, aClip);
  assert.equal((await call("GET", `/commentary-jobs/${aClip}/video`, { cookie: a.cookie })).status, 200, "own video plays");

  for (const [label, cookie] of [["another guest", b.cookie], ["no identity", undefined]]) {
    const job = await call("GET", `/commentary-jobs/${aClip}`, { cookie });
    assert(job.status === 404 || job.status === 401, `${label}: clip hidden (got ${job.status})`);
    const video = await call("GET", `/commentary-jobs/${aClip}/video`, { cookie });
    assert(video.status === 404 || video.status === 401, `${label}: video hidden (got ${video.status})`);
    const del = await call("DELETE", `/commentary-jobs/${aClip}`, { cookie });
    assert(del.status === 404 || del.status === 401, `${label}: cannot delete (got ${del.status})`);
  }
  assert.equal((await call("GET", `/commentary-jobs/${randomUUID()}`, { cookie: a.cookie })).status, 404, "guessed id");
  const listA = await call("GET", "/commentary-jobs?limit=20", { cookie: a.cookie });
  assert.deepEqual(listA.json.jobs.map(j => j.id), [aClip], "list shows only own clips");
  assert(!listA.json.jobs.some(j => j.id === bClip));
});

test("signing in with the guest cookie attaches the clip to the account on the first request", async () => {
  const guest = await startGuest();
  const { createHash } = await import("node:crypto");
  const guestId = "guest_" + createHash("sha256").update(guest.cookie.split("=")[1]).digest("hex").slice(0, 48);
  owners.add(guestId);
  const clip = await insertClip(guestId);
  const accountId = `acct_${randomUUID()}`;
  owners.add(accountId);
  globalThis.__clerk = () => ({ userId: "clerk_x", sessionClaims: { userId: accountId } });
  try {
    const view = await call("GET", `/commentary-jobs/${clip}`, { cookie: guest.cookie });
    assert.equal(view.status, 200, "the clip is visible to the new account immediately");
    assert(view.setCookie.some(c => c.startsWith("sps_guest=;")), "guest cookie cleared");
    const list = await call("GET", "/commentary-jobs?limit=20");
    assert(list.json.jobs.some(j => j.id === clip), "now in the account's clips");
  } finally {
    globalThis.__clerk = () => ({ userId: null });
  }
  const guestAgain = await call("GET", `/commentary-jobs/${clip}`, { cookie: guest.cookie });
  assert(guestAgain.status === 404 || guestAgain.status === 401, "no longer reachable as the guest");
});

test("uploads are rate-limited per guest", async () => {
  const guest = await startGuest();
  const { createHash } = await import("node:crypto");
  owners.add("guest_" + createHash("sha256").update(guest.cookie.split("=")[1]).digest("hex").slice(0, 48));
  let limited = false;
  for (let i = 0; i < 12; i++) {
    const r = await call("POST", "/commentary-jobs/uploads/request", { cookie: guest.cookie, body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" } });
    if (r.status === 429) { limited = true; break; }
  }
  assert(limited, "the 11th upload within an hour is refused");
});

const guestRows = async () => (await pool.query("SELECT id FROM users WHERE id LIKE 'guest\\_%'")).rows.map(r => r.id);

test("refused upload starts never create guest rows (limits run before any identity exists)", async () => {
  const before = new Set(await guestRows());
  const statuses = [];
  for (let i = 0; i < 26; i++) {
    const r = await call("POST", "/commentary-jobs/uploads/request", {
      body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" }, forwardedFor: "198.51.100.7, 10.0.0.1" });
    statuses.push(r.status);
  }
  const createdNow = (await guestRows()).filter(id => !before.has(id));
  createdNow.forEach(id => owners.add(id));
  assert(statuses.includes(429), "repeated cookie-less starts are refused");
  assert(createdNow.length <= 20, `at most 20 new guests per address per hour (created ${createdNow.length})`);
  const refused = statuses.filter(s => s === 429).length;
  assert.equal(createdNow.length, statuses.length - refused, "every refused request created nothing");
});

test("customers behind the same load balancer are not lumped together as one address", async () => {
  const before = new Set(await guestRows());
  for (let i = 0; i < 25; i++) {
    const r = await call("POST", "/commentary-jobs/uploads/request", {
      body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" }, forwardedFor: `203.0.113.${i + 1}, 10.0.0.1` });
    assert(r.status < 300, `customer ${i + 1} allowed (got ${r.status})`);
  }
  (await guestRows()).filter(id => !before.has(id)).forEach(id => owners.add(id));
});

const idOf = (cookie) => "guest_" + createHashSync("sha256").update(cookie.split("=")[1]).digest("hex").slice(0, 48);
import { createHash as createHashSync, randomBytes } from "node:crypto";

test("rotating unknown (well-formed) cookies cannot create guests past the limits", async () => {
  const before = new Set(await guestRows());
  const forged = [];
  const statuses = [];
  for (let i = 0; i < 26; i++) {
    const token = randomBytes(32).toString("base64url");
    forged.push("guest_" + createHashSync("sha256").update(token).digest("hex").slice(0, 48));
    const r = await call("POST", "/commentary-jobs/uploads/request", { cookie: `sps_guest=${token}`,
      body: { name: "clip.mp4", size: 1000, contentType: "video/mp4" }, forwardedFor: "192.0.2.77" });
    statuses.push(r.status);
  }
  const createdNow = (await guestRows()).filter(id => !before.has(id));
  createdNow.forEach(id => owners.add(id));
  assert(statuses.includes(429), "refused once the new-guest limit is reached");
  assert(createdNow.length <= 20, `at most 20 new guests (created ${createdNow.length})`);
  assert(!createdNow.some(id => forged.includes(id)), "an unknown cookie never becomes a guest identity");
});

/** Simulate a claim that has started moving rows but not yet committed. */
async function claimInFlight(statements) {
  const client = await pool.connect();
  await client.query("BEGIN");
  for (const [sql, params] of statements) await client.query(sql, params);
  return { commit: async () => { await client.query("COMMIT"); client.release(); } };
}

test("clip creation racing a claim: the clip follows the upload into the account", async () => {
  const guest = await startGuest();
  const guestId = idOf(guest.cookie);
  owners.add(guestId);
  const { rows: [upload] } = await pool.query(
    `INSERT INTO commentary_uploads (owner_id, file_name, mime_type, size_bytes, duration_seconds, width, height, frame_rate)
     VALUES ($1, 'clip.mp4', 'video/mp4', 1000, 15, 1080, 1920, 30) RETURNING id`, [guestId]);
  const accountId = `acct_${randomUUID()}`;
  owners.add(accountId);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [accountId]);
  // Claim has moved the upload but not committed; the guest's request is already in flight.
  const claim = await claimInFlight([["UPDATE commentary_uploads SET owner_id = $1 WHERE id = $2", [accountId, upload.id]]]);
  const pending = call("POST", "/commentary-jobs", { cookie: guest.cookie, body: {
    uploadId: upload.id, language: "en", personality: "epic", voiceId: "v1", focusMode: "team",
    teamName: "Rangers", rightsConfirmed: true } });
  await new Promise(resolve => setTimeout(resolve, 300));
  await claim.commit();
  await pending;
  const { rows } = await pool.query("SELECT owner_id FROM commentary_jobs WHERE upload_id = $1", [upload.id]);
  assert.equal(rows.length, 1, "exactly one clip");
  assert.equal(rows[0].owner_id, accountId, "the clip is not left behind on the emptied guest");
});

test("upload completion racing a claim: the upload is saved under the account", async () => {
  const guest = await startGuest();
  const guestId = idOf(guest.cookie);
  owners.add(guestId);
  const uploadId = guest.result.json.uploadId;
  const accountId = `acct_${randomUUID()}`;
  owners.add(accountId);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [accountId]);
  const claim = await claimInFlight([["UPDATE commentary_upload_intents SET owner_id = $1 WHERE id = $2", [accountId, uploadId]]]);
  const pending = call("POST", `/commentary-jobs/uploads/${uploadId}/complete`, { cookie: guest.cookie });
  await new Promise(resolve => setTimeout(resolve, 300));
  await claim.commit();
  const result = await pending;
  assert.equal(result.status, 201, JSON.stringify(result.json));
  const { rows } = await pool.query("SELECT owner_id FROM commentary_uploads WHERE id = $1", [uploadId]);
  assert.equal(rows[0]?.owner_id, accountId, "saved under the authoritative (locked) owner");
});
