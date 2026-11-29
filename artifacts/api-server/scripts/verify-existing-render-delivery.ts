/**
 * Reuse an existing completed Shotstack render to exercise worker delivery.
 * No new analysis, speech, or render POST is allowed by the seeded stage.
 * Run with the managed API workflow running, from artifacts/api-server.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { commentaryJobsTable, commentaryUploadsTable, sessionsTable, db, pool } from "@workspace/db";
import { createSession } from "../src/lib/auth";
import { deleteOwnedJobMedia } from "../src/lib/commentaryMediaLifecycle";
import { getMatchdayDataRoot } from "../src/lib/commentaryPipeline";
import { getPrivateObjectMetadata, readPrivateObject } from "../src/lib/commentaryStorage";

let jobId: string | undefined;
let ownerId: string | undefined;
let session: string | undefined;
try {
  const [real] = await db.select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable).innerJoin(commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id))
    .where(and(
      eq(commentaryJobsTable.status, "completed"),
      isNotNull(commentaryJobsTable.shotstackRenderId),
      isNotNull(commentaryUploadsTable.sourceObjectPath),
      sql`jsonb_array_length(${commentaryJobsTable.events}) > 0`,
      sql`jsonb_array_length(${commentaryJobsTable.segments}) > 0`,
    )).orderBy(asc(commentaryUploadsTable.sizeBytes)).limit(1);
  assert.ok(real, "a real existing completed render is required");
  ownerId = real.job.ownerId;
  session = await createSession({
    user: { id: ownerId }, access_token: "delivery-verification",
    expires_at: Math.floor(Date.now() / 1000) + 600,
  });
  jobId = randomUUID();
  const workDirectory = path.join(getMatchdayDataRoot(), "work", jobId);
  await mkdir(workDirectory, { recursive: true });
  await writeFile(path.join(workDirectory, "source-video"), "interrupted download");
  await db.insert(commentaryJobsTable).values({
    ...real.job,
    id: jobId,
    parentJobId: real.job.id,
    displayName: "Temporary storage delivery check",
    resultPath: null, resultObjectPath: null,
    status: "queued", stage: "delivery", progress: 90,
    processingAttempts: 0, startedAt: null, completedAt: null,
    leaseExpiresAt: null, errorMessage: null,
    createdAt: new Date(), updatedAt: new Date(),
    // Existing events, segments and render ID ensure the worker only resumes
    // delivery; no model call or new render can be required.
  });
  const deadline = Date.now() + 180_000;
  let result: typeof commentaryJobsTable.$inferSelect | undefined;
  while (Date.now() < deadline) {
    [result] = await db.select().from(commentaryJobsTable).where(eq(commentaryJobsTable.id, jobId));
    if (result?.status === "failed") throw new Error(result.errorMessage || "DELIVERY_CHECK_FAILED");
    if (result?.status === "completed") break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.equal(result?.status, "completed", "managed worker should finish the existing render delivery");
  assert.ok(result.resultObjectPath);
  assert.equal(result.resultPath, null, "finished output must not rely on local disk");
  assert.equal(result.shotstackRenderId, real.job.shotstackRenderId, "must reuse the existing render");
  const metadata = await getPrivateObjectMetadata(result.resultObjectPath);
  assert.ok(metadata.size > 0);
  const remote = await readPrivateObject(result.resultObjectPath, { start: 0, end: 1023 });
  const expectedBytes = new Uint8Array(await remote.arrayBuffer());
  // Port 8080 is the managed API workflow port, not a second server.
  const response = await fetch(`http://127.0.0.1:8080/api/commentary-jobs/${jobId}/video?download=1`, {
    headers: { Authorization: `Bearer ${session}`, Range: "bytes=0-1023" },
  });
  assert.equal(response.status, 206);
  assert.ok(response.headers.get("content-disposition")?.includes("attachment"));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), expectedBytes);
  console.log("PASS: managed worker recovered from a truncated source cache, resumed a real existing render, stored its MP4 privately, and served an authenticated download. No new render, speech, or analysis was requested.");
} finally {
  if (jobId && ownerId) {
    const outcome = await deleteOwnedJobMedia(jobId, ownerId, getMatchdayDataRoot());
    if (outcome === "processing") {
      console.error("Delivery verification is still processing; leave its tracked job for safe cleanup.");
    }
  }
  if (session) await db.delete(sessionsTable).where(eq(sessionsTable.sid, session));
  await pool.end();
}
