/**
 * Real App Storage + HTTP checks, using only disposable synthetic clips.
 * No Anthropic, ElevenLabs or Shotstack generation requests are made.
 */
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import {
  db, pool, usersTable, sessionsTable, commentaryJobsTable,
  commentaryUploadsTable, commentaryUploadIntentsTable,
} from "@workspace/db";
import app from "../src/app";
import { createSession } from "../src/lib/auth";
import {
  uploadLocalFileToPrivateStorage, downloadPrivateObject,
  privateObjectExists, deletePrivateObject,
} from "../src/lib/commentaryStorage";
import { cleanupExpiredMedia } from "../src/lib/commentaryMediaLifecycle";
import { getMatchdayDataRoot } from "../src/lib/commentaryPipeline";
import { probeVideo } from "../src/lib/mediaTools";
import { parseMediaRange } from "../src/lib/mediaRange";
import { mediaExpired, retentionCutoff } from "../src/lib/commentaryRetention";

const tag = randomUUID();
const owners = [`storage-test-${tag}-a`, `storage-test-${tag}-b`];
const directory = path.resolve(import.meta.dirname, "../../../generated-artifacts/storage-verification", tag);
const objects = new Set<string>();
const jobs: string[] = [];
const uploadIds: string[] = [];
const sessions: string[] = [];
let server: Server | undefined;
let origin = "";
let checks = 0;

function ok(condition: unknown, message: string) {
  assert.ok(condition, message);
  checks++;
}

async function serve() {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server!.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
}

async function closeServer() {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }
}

async function request(
  route: string, options: RequestInit = {}, owner = 0,
) {
  const headers = new Headers(options.headers);
  if (owner >= 0) headers.set("Authorization", `Bearer ${sessions[owner]}`);
  return fetch(`${origin}/api${route}`, { ...options, headers });
}

async function newUpload(fileName: string, bytes: Buffer) {
  const response = await request("/commentary-jobs/uploads/request", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: fileName, size: bytes.length, contentType: "video/mp4" }),
  });
  assert.equal(response.status, 200);
  const session = await response.json() as { uploadId: string; uploadURL: string };
  const [intent] = await db.select().from(commentaryUploadIntentsTable)
    .where(eq(commentaryUploadIntentsTable.id, session.uploadId));
  assert.ok(intent);
  objects.add(intent.objectPath);
  const put = await fetch(session.uploadURL, {
    method: "PUT", headers: { "Content-Type": "video/mp4" }, body: new Uint8Array(bytes),
  });
  assert.equal(put.status, 200);
  await put.body?.cancel();
  return session;
}

async function seedResult(uploadId: string, resultObjectPath: string) {
  const [job] = await db.insert(commentaryJobsTable).values({
    ownerId: owners[0], uploadId, personality: "professional",
    voiceId: "storage-test-no-generation", voiceName: "Storage verification",
    displayName: "Storage verification", teamName: "Storage test",
    focusMode: "team", status: "completed", stage: "done", progress: 100,
    resultObjectPath, resultPath: null,
    ...(jobs.length ? { parentJobId: jobs[0] } : {}),
  }).returning();
  assert.ok(job);
  jobs.push(job.id);
  return job.id;
}

try {
  assert.deepEqual(parseMediaRange("bytes=0-1", 100), { start: 0, end: 1 });
  assert.deepEqual(parseMediaRange("bytes=-2", 100), { start: 98, end: 99 });
  assert.deepEqual(parseMediaRange("bytes=95-999", 100), { start: 95, end: 99 });
  for (const range of ["bytes=100-", "bytes=10-9", "bytes=-0", "bytes=0-1,4-5", "bytes=-"]) {
    assert.equal(parseMediaRange(range, 100), "invalid");
  }
  ok(!mediaExpired(new Date()), "new uploads are available");
  ok(mediaExpired(new Date(retentionCutoff().getTime() - 1)), "expiry is enforced at seven days");
  await mkdir(directory, { recursive: true });
  const source = path.join(directory, "synthetic.mp4");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
    "-i", "color=c=green:s=320x240:r=25:d=12",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const bytes = await readFile(source);
  const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
  for (const owner of owners) {
    await db.insert(usersTable).values({ id: owner });
    sessions.push(await createSession({
      user: { id: owner }, access_token: "synthetic-test-session",
      expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
    }));
  }
  await serve();
  ok((await request("/commentary-jobs/uploads/request", { method: "POST" }, -1)).status === 401,
    "anonymous upload requests are denied");
  for (const invalid of [
    { name: "bad.exe", size: 20, contentType: "video/mp4" },
    { name: "bad.mp4", size: 104857601, contentType: "video/mp4" },
    { name: "bad.mp4", size: 0, contentType: "video/mp4" },
    { name: "bad.mp4", size: 20, contentType: "text/plain" },
  ]) {
    const response = await request("/commentary-jobs/uploads/request", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(invalid),
    });
    ok(response.status === 400, "invalid upload metadata is rejected");
  }
  const staged = await newUpload("storage-test.mp4", bytes);
  const unsigned = new URL(staged.uploadURL);
  unsigned.search = "";
  const unsignedResponse = await fetch(unsigned);
  ok([401, 403].includes(unsignedResponse.status), "raw bucket objects are not public");
  await unsignedResponse.body?.cancel();
  ok((await request(`/commentary-jobs/uploads/${staged.uploadId}/complete`,
    { method: "POST" }, 1)).status === 404, "another user cannot finalize an upload");
  const completed = await request(`/commentary-jobs/uploads/${staged.uploadId}/complete`, { method: "POST" });
  ok(completed.status === 201, "real private upload is validated and registered");
  const body = await completed.json() as { uploadId: string; durationSeconds: number };
  uploadIds.push(body.uploadId);
  ok(body.durationSeconds === 12, "server validates actual duration");
  const duplicate = await request(`/commentary-jobs/uploads/${staged.uploadId}/complete`, { method: "POST" });
  ok(duplicate.status === 201 && (await duplicate.json() as { uploadId: string }).uploadId === body.uploadId,
    "upload completion is idempotent");
  const [upload] = await db.select().from(commentaryUploadsTable)
    .where(eq(commentaryUploadsTable.id, body.uploadId));
  assert.ok(upload?.sourceObjectPath);
  objects.add(upload.sourceObjectPath);
  ok(upload.sourcePath === null, "source has no local-disk dependency");
  // Reusing the staged PUT capability must not corrupt the validated source.
  const overwrite = await fetch(staged.uploadURL, { method: "PUT", body: "invalid overwritten staged bytes" });
  await overwrite.body?.cancel();
  const restored = path.join(directory, "restored.mp4");
  await downloadPrivateObject(upload.sourceObjectPath, restored);
  ok(hash(await readFile(restored)) === hash(bytes), "validated source survives staged overwrite");
  ok((await probeVideo(restored)).durationSeconds === 12, "source can be rehydrated for rendering");
  const resultObject = await uploadLocalFileToPrivateStorage(restored, owners[0], "video/mp4");
  objects.add(resultObject);
  const jobId = await seedResult(upload.id, resultObject);
  // A separate stored result represents another variation of the same source.
  const secondResult = await uploadLocalFileToPrivateStorage(restored, owners[0], "video/mp4");
  objects.add(secondResult);
  const secondId = await seedResult(upload.id, secondResult);
  const video = `/commentary-jobs/${jobId}/video`;
  ok((await request(video, {}, -1)).status === 401, "anonymous video access is denied");
  for (const suffix of ["", "/video"]) {
    ok((await request(`/commentary-jobs/${jobId}${suffix}`, {}, 1)).status === 404,
      "other user's clip and video are hidden");
  }
  ok((await request(`/commentary-jobs/${jobId}`, { method: "DELETE" }, 1)).status === 404,
    "another user cannot delete a clip");
  const head = await request(video, { method: "HEAD" });
  ok(head.status === 200 && Number(head.headers.get("content-length")) === bytes.length,
    "HEAD returns the complete video size");
  const partial = await request(video, { headers: { Range: "bytes=0-99" } });
  ok(partial.status === 206 && partial.headers.get("content-range") === `bytes 0-99/${bytes.length}`,
    "mobile byte-range playback is supported");
  ok(hash(new Uint8Array(await partial.arrayBuffer())) === hash(bytes.subarray(0, 100)),
    "range response contains the requested bytes");
  const suffix = await request(video, { headers: { Range: "bytes=-100" } });
  ok(suffix.status === 206 && hash(new Uint8Array(await suffix.arrayBuffer())) === hash(bytes.subarray(-100)),
    "suffix byte ranges are correct");
  ok((await request(video, { headers: { Range: "bytes=999999999-" } })).status === 416,
    "unsatisfiable ranges are rejected");
  const download = await request(`${video}?download=1`);
  ok(download.status === 200 && download.headers.get("content-disposition")?.includes("attachment") &&
    hash(new Uint8Array(await download.arrayBuffer())) === hash(bytes), "phone-save download returns intact MP4 bytes");
  ok(download.headers.get("cache-control")?.includes("no-store"), "private videos are not publicly cached");
  await closeServer();
  await rm(restored);
  await rm(source);
  await serve();
  const afterRestart = await request(video);
  ok(afterRestart.status === 200 && hash(new Uint8Array(await afterRestart.arrayBuffer())) === hash(bytes),
    "new server instance serves stored video without any local media");
  ok((await request(`/commentary-jobs/${jobId}`, { method: "DELETE" })).status === 204,
    "owner can delete the first variation");
  ok(!(await privateObjectExists(resultObject)), "deletion removes the first stored result");
  ok(await privateObjectExists(upload.sourceObjectPath), "shared source remains for the other variation");
  const extra = await newUpload("delete-last-variation.mp4", bytes);
  const extraComplete = await request(`/commentary-jobs/uploads/${extra.uploadId}/complete`, { method: "POST" });
  assert.equal(extraComplete.status, 201);
  const extraBody = await extraComplete.json() as { uploadId: string };
  uploadIds.push(extraBody.uploadId);
  const [extraUpload] = await db.select().from(commentaryUploadsTable)
    .where(eq(commentaryUploadsTable.id, extraBody.uploadId));
  assert.ok(extraUpload?.sourceObjectPath);
  objects.add(extraUpload.sourceObjectPath);
  await writeFile(restored, bytes);
  const extraResult = await uploadLocalFileToPrivateStorage(restored, owners[0], "video/mp4");
  objects.add(extraResult);
  const extraJob = await seedResult(extraUpload.id, extraResult);
  ok((await request(`/commentary-jobs/${extraJob}`, { method: "DELETE" })).status === 204,
    "owner can delete the last variation");
  ok(!(await privateObjectExists(extraUpload.sourceObjectPath)) && !(await privateObjectExists(extraResult)),
    "deleting the last variation removes source and output");
  ok((await request(`/commentary-jobs/uploads/${extra.uploadId}/complete`, { method: "POST" })).status === 404,
    "an old upload session cannot resurrect a deleted clip");
  await db.update(commentaryUploadsTable)
    .set({ createdAt: new Date(retentionCutoff().getTime() - 60_000) })
    .where(eq(commentaryUploadsTable.id, upload.id));
  ok((await request(`/commentary-jobs/${secondId}/video`)).status === 404,
    "expired media is blocked before the cleanup sweep");
  ok((await request(`/commentary-jobs/${secondId}/retry`, { method: "POST" })).status === 404,
    "expired sources cannot be retried");
  await db.update(commentaryUploadIntentsTable)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(commentaryUploadIntentsTable.id, staged.uploadId));
  await cleanupExpiredMedia(getMatchdayDataRoot());
  ok(!(await privateObjectExists(upload.sourceObjectPath)) && !(await privateObjectExists(secondResult)),
    "expiry removes source and remaining stored result");
  const remainingUploads = await db.select().from(commentaryUploadsTable)
    .where(eq(commentaryUploadsTable.id, upload.id));
  ok(remainingUploads.length === 0, "expiry removes database references");
  const [stagingRecord] = await db.select().from(commentaryUploadIntentsTable)
    .where(eq(commentaryUploadIntentsTable.id, staged.uploadId));
  ok(!stagingRecord, "expired staged upload is cleaned");
  console.log(`PASS: ${checks} private-storage and HTTP checks; no paid AI/render calls.`);
} finally {
  await closeServer();
  for (const object of objects) await deletePrivateObject(object).catch(() => undefined);
  if (jobs.length) await db.delete(commentaryJobsTable).where(inArray(commentaryJobsTable.id, jobs));
  if (uploadIds.length) await db.delete(commentaryUploadsTable).where(inArray(commentaryUploadsTable.id, uploadIds));
  await db.delete(commentaryUploadIntentsTable).where(inArray(commentaryUploadIntentsTable.ownerId, owners));
  await db.delete(sessionsTable).where(inArray(sessionsTable.sid, sessions));
  await db.delete(usersTable).where(inArray(usersTable.id, owners));
  await rm(directory, { recursive: true, force: true });
  await pool.end();
}
