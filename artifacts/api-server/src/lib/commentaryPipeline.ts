import {
  commentaryJobsTable,
  commentaryUploadsTable,
  pool,
  db,
  type CommentarySegment,
} from "@workspace/db";
import { and, eq, lt } from "drizzle-orm";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { batchProcess } from "@workspace/integrations-gemini-ai/batch";
import { logger } from "./logger";
import {
  analyzeFootballFrames,
  generateCommentarySegments,
  generateSpeech,
  listAvailableVoices,
  shortenCommentarySegment,
} from "./commentaryAi";
import {
  extractFrames,
  mixNarrationIntoVideo,
  probeVideo,
} from "./mediaTools";
import {
  createSignedSourceUrl,
  downloadShotstackOutput,
  renderWithShotstack,
} from "./shotstack";

const ROOT = path.resolve(process.cwd(), ".data", "matchday-ai");
const WORKER_POLL_MS = 2_500;
const LEASE_MS = 2 * 60 * 1000;
const MAX_PROCESSING_ATTEMPTS = 3;
const MIN_CONFIDENCE = 0.55;

let pollTimer: NodeJS.Timeout | undefined;
let pollInFlight = false;
let cleanupTimer: NodeJS.Timeout | undefined;
let workerStarting = false;

export function getMatchdayDataRoot(): string {
  return ROOT;
}

export function startCommentaryWorker(): void {
  if (workerStarting || pollTimer) return;
  workerStarting = true;

  void (async () => {
    try {
      await recoverExpiredJobs();
      await cleanupExpiredData();
    } catch (error) {
      logger.error(
        { errorName: errorName(error) },
        "Commentary worker startup recovery failed",
      );
    }

    pollTimer = setInterval(() => {
      void pollForJob();
    }, WORKER_POLL_MS);
    cleanupTimer = setInterval(() => {
      void cleanupExpiredData().catch((error: unknown) => {
        logger.error({ errorName: errorName(error) }, "Commentary file cleanup failed");
      });
    }, 12 * 60 * 60 * 1000);
    pollTimer.unref();
    cleanupTimer.unref();
    logger.info("Commentary job worker started");
  })();
}

async function pollForJob(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    const claimed = await pool.query<{ id: string }>(
      `WITH candidate AS (
        SELECT id
        FROM commentary_jobs
        WHERE status = 'queued'
          AND processing_attempts < $1
        ORDER BY created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE commentary_jobs AS job
      SET status = 'processing',
          stage = CASE WHEN job.stage = 'queued' THEN 'analysis' ELSE job.stage END,
          progress = GREATEST(job.progress, 5),
          processing_attempts = job.processing_attempts + 1,
          started_at = COALESCE(job.started_at, NOW()),
          lease_expires_at = NOW() + INTERVAL '2 minutes',
          updated_at = NOW()
      FROM candidate
      WHERE job.id = candidate.id
      RETURNING job.id`,
      [MAX_PROCESSING_ATTEMPTS],
    );
    const jobId = claimed.rows[0]?.id;
    if (!jobId) return;

    void processJob(jobId)
      .catch(async (error: unknown) => {
        logger.error(
          { jobId, errorName: errorName(error) },
          "Commentary job failed",
        );
        if (error instanceof Error && error.message === "SHOTSTACK_RENDER_FAILED") {
          await db.update(commentaryJobsTable).set({ shotstackRenderId: null })
            .where(eq(commentaryJobsTable.id, jobId));
        }
        await markJobFailed(jobId, safeFailureMessage(error));
      })
      .finally(() => {
        pollInFlight = false;
      });
    return;
  } catch (error) {
    logger.error({ errorName: errorName(error) }, "Commentary queue poll failed");
  } finally {
    if (!pollInFlight) return;
    if (pollInFlight && !activeJobId) pollInFlight = false;
  }
}

let activeJobId: string | null = null;

async function processJob(jobId: string): Promise<void> {
  activeJobId = jobId;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  try {
    heartbeatTimer = setInterval(() => {
      void extendLease(jobId).catch((error: unknown) => {
        logger.warn({ jobId, errorName: errorName(error) }, "Commentary worker lease refresh failed");
      });
    }, 25_000);
    heartbeatTimer.unref();

    await mkdir(path.join(ROOT, "work"), { recursive: true });
    const workDir = path.join(ROOT, "work", jobId);
    await mkdir(workDir, { recursive: true });

    let loaded = await loadJob(jobId);
    if (!loaded) return;
    await assertJobStillProcessing(jobId);

    if (loaded.job.stage === "analysis" || loaded.job.events.length === 0) {
      await setStage(jobId, "analysis", 10);
      const frames = await extractFrames(
        loaded.upload.sourcePath,
        path.join(workDir, "frames"),
      );
      const events = await analyzeFootballFrames(
        frames,
        loaded.upload.durationSeconds,
        (completed, total) => {
          const progress = 10 + Math.round((completed / Math.max(total, 1)) * 22);
          void updateJob(jobId, { progress });
        },
      );
      if (events.length === 0) {
        throw new Error("NO_VERIFIED_FOOTBALL_ACTION");
      }
      await updateJob(jobId, {
        events,
        stage: "commentary",
        progress: 34,
      });
      loaded = await requireJob(jobId);
    }

    if (loaded.job.stage === "commentary" || loaded.job.segments.length === 0) {
      await assertJobStillProcessing(jobId);
      const segments = await generateCommentarySegments({
        events: loaded.job.events.filter(
          (event) => event.confidence >= MIN_CONFIDENCE,
        ),
        durationSeconds: loaded.upload.durationSeconds,
        personality: loaded.job.personality as
          | "professional"
          | "epic"
          | "hilarious"
          | "savage",
        playerName: loaded.job.playerName,
        teamName: loaded.job.teamName,
      });
      if (segments.length === 0) {
        throw new Error("NO_COMMENTARY_SEGMENTS");
      }
      await updateJob(jobId, {
        segments,
        stage: "voice",
        progress: 42,
      });
      loaded = await requireJob(jobId);
    }

    const mixedVideoPath = path.join(workDir, "mixed.mp4");
    if (loaded.job.stage === "voice" || !(await fileExists(mixedVideoPath))) {
      await assertJobStillProcessing(jobId);
      await setStage(jobId, "voice", Math.max(42, loaded.job.progress));
      const voice = (await listAvailableVoices()).find(
        (item) => item.voiceId === loaded.job.voiceId,
      );
      if (!voice) throw new Error("ELEVENLABS_VOICE_NOT_AVAILABLE");

      const audioTracks = await makeAudioTracks({
        jobId,
        workDir,
        segments: loaded.job.segments,
        voiceId: loaded.job.voiceId,
        personality: loaded.job.personality as
          | "professional"
          | "epic"
          | "hilarious"
          | "savage",
        clipDuration: loaded.upload.durationSeconds,
      });

      await mixNarrationIntoVideo({
        videoPath: loaded.upload.sourcePath,
        audioTracks,
        outputPath: mixedVideoPath,
        durationSeconds: loaded.upload.durationSeconds,
        hasAudio: (await probeVideo(loaded.upload.sourcePath)).hasAudio,
      });
      await updateJob(jobId, {
        segments: audioTracks.map((track) => track.segment),
        voiceName: voice.name,
        stage: "render",
        progress: 70,
      });
      loaded = await requireJob(jobId);
    }

    if (loaded.job.stage === "render" || loaded.job.stage === "delivery") {
      await assertJobStillProcessing(jobId);
      await setStage(jobId, "render", 72);
      const sourceUrl = createSignedSourceUrl(loaded.upload.id, jobId, "mixed");
      const remoteOutputUrl = await renderWithShotstack({
        sourceUrl,
        durationSeconds: loaded.upload.durationSeconds,
        width: loaded.upload.width,
        height: loaded.upload.height,
        frameRate: loaded.upload.frameRate,
        playerName: loaded.job.playerName,
        teamName: loaded.job.teamName,
        existingRenderId: loaded.job.shotstackRenderId,
        onRenderId: async (shotstackRenderId) => {
          await updateJob(jobId, { shotstackRenderId });
        },
        onPoll: async () => {
          await assertJobStillProcessing(jobId);
          await updateJob(jobId, { progress: 76 });
        },
      });

      await assertJobStillProcessing(jobId);
      await setStage(jobId, "delivery", 93);
      let resultPath = loaded.job.resultPath;
      if (!resultPath || !(await fileExists(resultPath))) {
        resultPath = await downloadShotstackOutput(remoteOutputUrl, jobId);
      }
      await updateJob(jobId, {
        resultPath,
        status: "completed",
        stage: "done",
        progress: 100,
        completedAt: new Date(),
        leaseExpiresAt: null,
        errorMessage: null,
      });
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (activeJobId === jobId) activeJobId = null;
  }
}

async function makeAudioTracks({
  jobId,
  workDir,
  segments,
  voiceId,
  personality,
  clipDuration,
}: {
  jobId: string;
  workDir: string;
  segments: CommentarySegment[];
  voiceId: string;
  personality: "professional" | "epic" | "hilarious" | "savage";
  clipDuration: number;
}): Promise<Array<{ path: string; startSeconds: number; segment: CommentarySegment }>> {
  const inputs = segments.map((segment, index) => ({ segment, index }));
  const generated = await batchProcess(
    inputs,
    async ({ segment, index }) => {
      await assertJobStillProcessing(jobId);
      const outputPath = path.join(workDir, `speech-${index}.mp3`);
      const metadataPath = path.join(workDir, `speech-${index}.json`);
      if (await fileExists(outputPath) && (await fileExists(metadataPath))) {
        const duration = await probeAudioDuration(outputPath);
        const metadata = JSON.parse(
          await readFile(metadataPath, "utf8"),
        ) as { voiceId?: string; spokenText?: string };
        if (
          metadata.voiceId === voiceId &&
          typeof metadata.spokenText === "string" &&
          duration > 0 &&
          duration <= segment.targetDurationSeconds + 0.12
        ) {
          return {
            path: outputPath,
            duration,
            segment: {
              ...segment,
              spokenText: metadata.spokenText,
              targetDurationSeconds: duration,
            },
          };
        }
      }

      const bytes = await generateSpeech({
        voiceId,
        text: segment.spokenText,
        personality,
      });
      await writeFile(outputPath, bytes);
      let duration = await probeAudioDuration(outputPath);
      let actualSegment = segment;

      if (duration > segment.targetDurationSeconds + 0.12) {
        const maxWords = Math.max(
          2,
          Math.floor(segment.targetDurationSeconds * 2.05),
        );
        const shorterText = await shortenCommentarySegment({
          text: segment.spokenText,
          maxWords,
          personality,
        });
        if (!shorterText) throw new Error("COMMENTARY_SHORTENING_FAILED");
        const shortenedBytes = await generateSpeech({
          voiceId,
          text: shorterText,
          personality,
        });
        await writeFile(outputPath, shortenedBytes);
        duration = await probeAudioDuration(outputPath);
        actualSegment = { ...segment, spokenText: shorterText };
      }

      if (duration > segment.targetDurationSeconds + 0.12) {
        throw new Error("VOICE_SEGMENT_EXCEEDS_AVAILABLE_TIME");
      }
      await writeFile(
        metadataPath,
        JSON.stringify({ voiceId, spokenText: actualSegment.spokenText }),
      );
      return {
        path: outputPath,
        duration,
        segment: {
          ...actualSegment,
          targetDurationSeconds: duration,
        },
      };
    },
    {
      concurrency: 1,
      retries: 2,
      minTimeout: 1_000,
      maxTimeout: 6_000,
      onProgress: (completed, total) => {
        const progress = 45 + Math.round((completed / Math.max(total, 1)) * 20);
        void updateJob(jobId, { progress });
      },
    },
  );

  const sorted = generated.sort(
    (a, b) => a.segment.startSeconds - b.segment.startSeconds,
  );
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index];
    const next = sorted[index + 1];
    const gap = (next?.segment.startSeconds ?? clipDuration) - current.segment.startSeconds;
    if (current.duration > gap + 0.12) {
      throw new Error("VOICE_SEGMENT_OVERLAP");
    }
  }

  return sorted.map(({ path: trackPath, segment }) => ({
    path: trackPath,
    startSeconds: segment.startSeconds,
    segment,
  }));
}

async function probeAudioDuration(filePath: string): Promise<number> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const { stdout } = await run(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  return Number(stdout.trim());
}

async function loadJob(jobId: string) {
  const rows = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(eq(commentaryJobsTable.id, jobId))
    .limit(1);
  return rows[0] ?? null;
}

async function requireJob(jobId: string) {
  const row = await loadJob(jobId);
  if (!row) throw new Error("JOB_DELETED");
  return row;
}

async function assertJobStillProcessing(jobId: string): Promise<void> {
  const [job] = await db
    .select({ status: commentaryJobsTable.status })
    .from(commentaryJobsTable)
    .where(eq(commentaryJobsTable.id, jobId))
    .limit(1);
  if (job?.status !== "processing") throw new Error("JOB_DELETED");
}

async function updateJob(
  jobId: string,
  values: Partial<typeof commentaryJobsTable.$inferInsert>,
): Promise<void> {
  const [updated] = await db
    .update(commentaryJobsTable)
    .set({
      updatedAt: new Date(),
      leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      ...values,
    })
    .where(eq(commentaryJobsTable.id, jobId))
    .returning({ id: commentaryJobsTable.id });
  if (!updated) throw new Error("JOB_DELETED");
}

async function setStage(
  jobId: string,
  stage: string,
  progress: number,
): Promise<void> {
  await updateJob(jobId, { stage, progress });
}

async function extendLease(jobId: string): Promise<void> {
  await db
    .update(commentaryJobsTable)
    .set({ leaseExpiresAt: new Date(Date.now() + LEASE_MS) })
    .where(
      and(
        eq(commentaryJobsTable.id, jobId),
        eq(commentaryJobsTable.status, "processing"),
      ),
    );
}

async function recoverExpiredJobs(): Promise<void> {
  const now = new Date();
  await db
    .update(commentaryJobsTable)
    .set({
      status: "queued",
      leaseExpiresAt: null,
      errorMessage: "The worker restarted; this job is queued to resume safely.",
      updatedAt: now,
    })
    .where(
      and(
        eq(commentaryJobsTable.status, "processing"),
        lt(commentaryJobsTable.leaseExpiresAt, now),
        lt(commentaryJobsTable.processingAttempts, MAX_PROCESSING_ATTEMPTS),
      ),
    );

  await db
    .update(commentaryJobsTable)
    .set({
      status: "failed",
      leaseExpiresAt: null,
      errorMessage: "The worker restarted too many times before this job finished.",
      updatedAt: now,
    })
    .where(
      and(
        eq(commentaryJobsTable.status, "processing"),
        lt(commentaryJobsTable.leaseExpiresAt, now),
      ),
    );
}

async function markJobFailed(jobId: string, message: string): Promise<void> {
  await db
    .update(commentaryJobsTable)
    .set({
      status: "failed",
      leaseExpiresAt: null,
      errorMessage: message,
      updatedAt: new Date(),
    })
    .where(eq(commentaryJobsTable.id, jobId));
}

async function cleanupExpiredData(): Promise<void> {
  const retentionDays = configuredRetentionDays();
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const expired = await db
    .select()
    .from(commentaryUploadsTable)
    .where(lt(commentaryUploadsTable.createdAt, cutoff));

  for (const upload of expired) {
    const [activeJob] = await db
      .select({ id: commentaryJobsTable.id })
      .from(commentaryJobsTable)
      .where(
        and(
          eq(commentaryJobsTable.uploadId, upload.id),
          eq(commentaryJobsTable.status, "processing"),
        ),
      )
      .limit(1);
    if (activeJob) continue;

    const relatedJobs = await db
      .select({ id: commentaryJobsTable.id, resultPath: commentaryJobsTable.resultPath })
      .from(commentaryJobsTable)
      .where(eq(commentaryJobsTable.uploadId, upload.id));
    for (const job of relatedJobs) {
      if (job.resultPath) await rm(job.resultPath, { force: true }).catch(() => undefined);
      await rm(path.join(ROOT, "work", job.id), { recursive: true, force: true }).catch(() => undefined);
    }
    await db
      .delete(commentaryJobsTable)
      .where(eq(commentaryJobsTable.uploadId, upload.id));
    await rm(upload.sourcePath, { force: true }).catch(() => undefined);
    await db
      .delete(commentaryUploadsTable)
      .where(eq(commentaryUploadsTable.id, upload.id));
  }
}

function configuredRetentionDays(): number {
  const parsed = Number(process.env.MATCHDAY_RETENTION_DAYS ?? "7");
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 30 ? parsed : 7;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    const file = await stat(filePath);
    return file.isFile() && file.size > 0;
  } catch {
    return false;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function safeFailureMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "JOB_DELETED") return "This clip was deleted while it was processing.";
  if (code === "NO_VERIFIED_FOOTBALL_ACTION") {
    return "No clear football action could be verified. Try a clip with more visible play.";
  }
  if (code === "NO_COMMENTARY_SEGMENTS") {
    return "The verified moments were too brief to commentate safely. Try another clip.";
  }
  if (code === "ELEVENLABS_VOICE_NOT_AVAILABLE") {
    return "That voice is no longer available in the connected voice account.";
  }
  if (code === "ELEVENLABS_VOICES_PERMISSION_MISSING") {
    return "ElevenLabs denied voice access. Update the connected key with voices_read permission.";
  }
  if (code === "SIGNED_MEDIA_DELIVERY_NOT_CONFIGURED") {
    return "The video renderer cannot reach this private test server. Check the project’s preview domain.";
  }
  if (code.startsWith("ELEVENLABS_HTTP_")) {
    return "ElevenLabs could not generate the selected voice. Check its account access and retry.";
  }
  if (code.startsWith("SHOTSTACK_HTTP_") || code.startsWith("SHOTSTACK_")) {
    return "Shotstack could not render this video. Check its account access and retry.";
  }
  if (code.startsWith("VOICE_") || code.startsWith("COMMENTARY_")) {
    return "The commentary could not fit the available speaking time. Retry to generate a new version.";
  }
  if (code.startsWith("GEMINI_") || code.startsWith("MODEL_")) {
    return "Gemini could not analyze this clip. Check integration access and retry.";
  }
  if (code.startsWith("ANTHROPIC_")) {
    return "Claude could not create the commentary. Check integration access and retry.";
  }
  return "Processing stopped before the video was finished. Check service access and retry.";
}

