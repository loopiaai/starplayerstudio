import {
  commentaryJobsTable,
  commentaryUploadsTable,
  pool,
  db,
  type CommentarySegment,
} from "@workspace/db";
import { and, eq, lt } from "drizzle-orm";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";
import { queueVerifiedPaidCommentaryJobs, refreshPendingCommentaryPayments } from "./commentaryPayments";
import { cleanupExpiredMedia, migrateLegacyMedia } from "./commentaryMediaLifecycle";
import { mediaExpired } from "./commentaryRetention";
import {
  ensureLocalPrivateSource,
  deletePrivateObject,
  privateObjectExists,
  uploadLocalFileToPrivateStorage,
} from "./commentaryStorage";
import { BROADCAST_VOICE_VERSION, planCrowdReactions } from "./broadcastAudio";
import { goalCry } from "./goalPerformance";
import { mentionsName, suppliedNames } from "./commentaryPersonalisation";
import { fitAdaptiveVoiceTracks } from "./adaptiveVoiceTracks";
import { commentaryLanguage, type CommentaryLanguage } from "./commentaryLanguage";
import {
  analyzeFootballFrames,
  generateCommentarySegments,
  generateSpeech,
  listAvailableVoices,
  shortenCommentarySegment,
} from "./commentaryAi";
import {
  changeAudioTempo,
  extractFrames,
  mixNarrationIntoVideo,
  probeAudioDuration,
  probeVideo,
} from "./mediaTools";
import {
  MAX_TEMPO_FACTOR,
  MIN_SLOT_SECONDS,
  countWords,
  shortenedWordBudget,
  tempoFactorToFit,
  type VoiceSlot,
} from "./voiceTiming";
import {
  deleteShotstackSource,
  downloadShotstackOutput,
  renderWithShotstack,
  uploadSourceToShotstack,
} from "./shotstack";

import { serverAudioAssetPath } from "./serverAssets";

const ROOT = path.resolve(process.cwd(), ".data", "matchday-ai");
const WORKER_POLL_MS = 2_500;
const LEASE_MS = 2 * 60 * 1000;
const MAX_PROCESSING_ATTEMPTS = 3;
const MIN_CONFIDENCE = 0.55;

let pollTimer: NodeJS.Timeout | undefined;
let pollInFlight = false;
let cleanupTimer: NodeJS.Timeout | undefined;
let workerStarting = false;
let nextRecoveryAt = 0;
let paymentReconcileInFlight = false;

export function getMatchdayDataRoot(): string {
  return ROOT;
}

export function startCommentaryWorker(): void {
  if (workerStarting || pollTimer) return;
  workerStarting = true;

  void (async () => {
    try {
      await migrateLegacyMedia();
      await recoverExpiredJobs();
      await cleanupExpiredMedia(ROOT);
    } catch (error) {
      logger.error(
        { errorName: errorName(error) },
        "Commentary worker startup recovery failed",
      );
    }

    pollTimer = setInterval(() => {
      void pollForJob();
    }, WORKER_POLL_MS);
    // Payment confirmations must not wait for another clip's render to finish.
    setInterval(() => { void reconcilePayments(); }, 5_000);
    void reconcilePayments();
    cleanupTimer = setInterval(() => {
      void cleanupExpiredMedia(ROOT).catch((error: unknown) => {
        logger.error({ errorName: errorName(error) }, "Commentary file cleanup failed");
      });
    }, 15 * 60 * 1000);
    pollTimer.unref();
    cleanupTimer.unref();
    logger.info("Commentary job worker started");
  })();
}

async function pollForJob(): Promise<void> {
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    // A restart can happen before the old two-minute lease expires. Recover
    // again later, not only once at startup, or that job would stay stuck.
    if (Date.now() >= nextRecoveryAt) {
      await recoverExpiredJobs();
      nextRecoveryAt = Date.now() + 30_000;
    }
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
          {
            jobId,
            errorName: errorName(error),
            errorCode: error instanceof Error ? error.message.slice(0, 200) : null,
            toolStderr: toolStderrTail(error),
          },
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

async function reconcilePayments(): Promise<void> {
  if (paymentReconcileInFlight) return;
  paymentReconcileInFlight = true;
  try {
    await refreshPendingCommentaryPayments();
    await queueVerifiedPaidCommentaryJobs();
  } catch (error) {
    logger.error(
      { errorName: errorName(error) },
      "Stripe payment confirmation will be retried",
    );
  } finally {
    paymentReconcileInFlight = false;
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
    if (mediaExpired(loaded.upload.createdAt)) throw new Error("SOURCE_CLIP_EXPIRED");
    const sourcePath = path.join(workDir, "source-video");
    if (!loaded.upload.sourceObjectPath) throw new Error("SOURCE_CLIP_UNAVAILABLE");
    await ensureLocalPrivateSource(
      loaded.upload.sourceObjectPath,
      loaded.upload.sizeBytes,
      sourcePath,
    );
    const focusMode = loaded.job.focusMode === "team" || !loaded.job.playerName
      ? "team"
      : "player";
    await assertJobStillProcessing(jobId);

    if (loaded.job.stage === "analysis" || loaded.job.events.length === 0) {
      await setStage(jobId, "analysis", 10);
      const frames = await extractFrames(
        sourcePath,
        path.join(workDir, "frames"),
      );
      const events = await analyzeFootballFrames(
        frames,
        loaded.upload.durationSeconds,
        (completed, total) => {
          const progress = 10 + Math.round((completed / Math.max(total, 1)) * 22);
          void updateJob(jobId, { progress });
        },
        {
          focusMode,
          playerName: loaded.job.playerName,
          teamName: loaded.job.teamName,
          playerRole: loaded.job.playerRole as "goalkeeper" | "defender" | "midfielder" | "forward" | "unspecified" | null,
          playerCue: loaded.job.playerCue,
          focusNote: loaded.job.focusNote,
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
        language: commentaryLanguage(loaded.job.language),
        voiceId: loaded.job.voiceId,
        events: loaded.job.events.filter(
          (event) => event.confidence >= MIN_CONFIDENCE,
        ),
        durationSeconds: loaded.upload.durationSeconds,
        personality: loaded.job.personality as
          | "professional"
          | "epic"
          | "hilarious"
          | "savage",
        focusMode,
        playerName: loaded.job.playerName,
        teamName: loaded.job.teamName,
        playerRole: loaded.job.playerRole as "goalkeeper" | "defender" | "midfielder" | "forward" | "unspecified" | null,
        playerCue: loaded.job.playerCue,
        focusNote: loaded.job.focusNote,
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
    if (
      loaded.job.stage === "voice" ||
      (!(await fileExists(mixedVideoPath)) && !loaded.job.shotstackRenderId)
    ) {
      await assertJobStillProcessing(jobId);
      await setStage(jobId, "voice", Math.max(42, loaded.job.progress));
      // A historical choice must remain renderable even when removed from
      // the shortlist for new jobs.
      const voice = (await listAvailableVoices({ curated: false })).find(
        (item) => item.voiceId === loaded.job.voiceId,
      );
      if (!voice) throw new Error("ELEVENLABS_VOICE_NOT_AVAILABLE");

      const audioTracks = await makeAudioTracks({
        language: commentaryLanguage(loaded.job.language),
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
        requiredNames: suppliedNames(loaded.job.playerName, loaded.job.teamName),
        primaryPlayerName: focusMode === "player" ? loaded.job.playerName : null,
        events: loaded.job.events,
      });

      await mixNarrationIntoVideo({
        videoPath: sourcePath,
        audioTracks,
        outputPath: mixedVideoPath,
        durationSeconds: loaded.upload.durationSeconds,
        hasAudio: (await probeVideo(sourcePath)).hasAudio,
        ambiencePath: serverAudioAssetPath("stadiumCrowdLoop"),
        reactionTracks: planCrowdReactions(
          loaded.job.events,
          loaded.upload.durationSeconds,
        ).map((startSeconds) => ({
            path: serverAudioAssetPath("crowdReaction"),
            startSeconds,
          })),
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
      // Re-uploading is only needed when there is no render in flight to resume.
      let ingested: { sourceId: string; sourceUrl: string } | null = null;
      if (!loaded.job.shotstackRenderId) {
        ingested = await uploadSourceToShotstack(mixedVideoPath, async () => {
          await assertJobStillProcessing(jobId);
        });
      }
      let remoteOutputUrl: string;
      try {
        remoteOutputUrl = await renderWithShotstack({
          sourceUrl: ingested?.sourceUrl ?? "",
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
      } finally {
        if (ingested) await deleteShotstackSource(ingested.sourceId);
      }

      await assertJobStillProcessing(jobId);
      await setStage(jobId, "delivery", 93);
      let resultObjectPath = loaded.job.resultObjectPath;
      let resultPath: string | null = null;
      if (!resultObjectPath || !(await privateObjectExists(resultObjectPath))) {
        resultPath = await downloadShotstackOutput(remoteOutputUrl, jobId);
        resultObjectPath = await uploadLocalFileToPrivateStorage(
          resultPath, loaded.job.ownerId, "video/mp4",
        );
      }
      try {
        await updateJob(jobId, {
          resultPath: null,
          resultObjectPath,
          status: "completed",
          stage: "done",
          progress: 100,
          completedAt: new Date(),
          leaseExpiresAt: null,
          errorMessage: null,
        });
      } catch (error) {
        // Expiry/deletion must never strand a newly uploaded result.
        if (resultObjectPath !== loaded.job.resultObjectPath) {
          await deletePrivateObject(resultObjectPath).catch(() => undefined);
        }
        throw error;
      }
      if (resultPath) await rm(resultPath, { force: true }).catch(() => undefined);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (activeJobId === jobId) activeJobId = null;
  }
}

const VOICE_CACHE_VERSION = BROADCAST_VOICE_VERSION;
const MAX_SHORTEN_ATTEMPTS = 2;

type FittedLine = {
  path: string;
  duration: number;
  segment: CommentarySegment;
};

export async function makeAudioTracks({
  language,
  jobId,
  workDir,
  segments,
  voiceId,
  personality,
  clipDuration,
  requiredNames,
  primaryPlayerName = null,
  events = [],
  checkActive = () => assertJobStillProcessing(jobId),
  onProgress = (completed: number, total: number) => updateJob(jobId, {
    progress: 45 + Math.round(completed / Math.max(total, 1) * 20),
  }),
}: {
  language: CommentaryLanguage;
  jobId: string;
  workDir: string;
  segments: CommentarySegment[];
  voiceId: string;
  personality: "professional" | "epic" | "hilarious" | "savage";
  clipDuration: number;
  requiredNames: string[];
  primaryPlayerName?: string | null;
  events?: import("@workspace/db").SportEvent[];
  checkActive?: () => Promise<void>;
  onProgress?: (completed: number, total: number) => Promise<void>;
}): Promise<Array<{ path: string; startSeconds: number; segment: CommentarySegment }>> {
  const { lines: fitted, omitted, recovered } = await fitAdaptiveVoiceTracks({
    segments, clipDuration, requiredNames, primaryPlayerName, language, voiceId, events, onProgress,
    fit: async (slot, protectedNames) => {
      await checkActive();
      return fitLineToSlot({ language, jobId, workDir, slot, voiceId, personality, protectedNames, checkActive });
    },
  });

  if (omitted.length > 0) {
    logger.warn(
      { jobId, omitted, kept: fitted.length, total: segments.length, recovered },
      "Voice timing adapted; essential names and goal calls verified",
    );
  }

  return fitted.map(({ path: trackPath, segment }) => ({
    path: trackPath,
    startSeconds: segment.startSeconds,
    segment,
  }));
}

/**
 * Fits one line into its real speaking window. Ladder:
 * 1. synthesize as written; 2. gentle speed-up (≤18%);
 * 3. rewrite shorter using the voice's measured pace, then repeat;
 * 4. omit the line rather than failing the whole clip.
 */
async function fitLineToSlot({
  language,
  jobId,
  workDir,
  slot,
  voiceId,
  personality,
  protectedNames,
  checkActive,
}: {
  language: CommentaryLanguage;
  jobId: string;
  workDir: string;
  slot: VoiceSlot;
  voiceId: string;
  personality: "professional" | "epic" | "hilarious" | "savage";
  protectedNames: string[];
  checkActive: () => Promise<void>;
}): Promise<{ ok: true; value: FittedLine } | { ok: false; reason: string }> {
  const { segment, slotSeconds, index } = slot;
  if (slotSeconds < MIN_SLOT_SECONDS) {
    return { ok: false, reason: "slot_too_short" };
  }

  const outputPath = path.join(workDir, `speech-${index}.mp3`);
  const metadataPath = path.join(workDir, `speech-${index}.json`);
  const rawPath = path.join(workDir, `speech-${index}-raw.mp3`);

  const cached = await readCachedLine(outputPath, metadataPath, {
    language,
    voiceId,
    sourceText: segment.spokenText,
    slotSeconds,
    personality,
    delivery: segment.delivery,
  });
  if (cached && protectedNames.every(name => mentionsName(cached.spokenText, name))) {
    return {
      ok: true,
      value: {
        path: outputPath,
        duration: cached.duration,
        segment: {
          ...segment,
          spokenText: cached.spokenText,
          targetDurationSeconds: round2(cached.duration),
        },
      },
    };
  }
  // Repeated worker attempts must not re-bill the same impossible short slot.
  // A wider slot or changed script/voice gets a fresh attempt.
  try {
    const previous = JSON.parse(await readFile(metadataPath, "utf8"));
    if (previous.version === VOICE_CACHE_VERSION && previous.language === language &&
      previous.voiceId === voiceId && previous.personality === personality &&
      previous.delivery === segment.delivery && previous.sourceText === segment.spokenText &&
      previous.omittedForSlot === slotSeconds) {
      return { ok: false, reason: "cached_timing_omission" };
    }
  } catch { /* No valid timing omission was cached. */ }

  let text = segment.spokenText.trim();
  for (let attempt = 0; attempt <= MAX_SHORTEN_ATTEMPTS; attempt += 1) {
    await checkActive();
    await writeFile(
      rawPath,
      await generateSpeech({
        language,
        voiceId,
        text,
        personality,
        delivery: segment.delivery,
      }),
    );
    const rawDuration = await probeAudioDuration(rawPath);
    if (!(rawDuration > 0)) throw new Error("ELEVENLABS_EMPTY_AUDIO");

    const tempo = tempoFactorToFit(rawDuration, slotSeconds);
    if (tempo !== null) {
      if (tempo === 1) {
        await rename(rawPath, outputPath);
      } else {
        await changeAudioTempo(rawPath, outputPath, tempo);
        await rm(rawPath, { force: true });
      }
      const duration = await probeAudioDuration(outputPath);
      if (duration > 0 && duration <= slotSeconds) {
        await writeFile(
          metadataPath,
          JSON.stringify({
            version: VOICE_CACHE_VERSION,
            language,
            voiceId,
            personality,
            delivery: segment.delivery,
            sourceText: segment.spokenText,
            spokenText: text,
          }),
        );
        return {
          ok: true,
          value: {
            path: outputPath,
            duration,
            segment: {
              ...segment,
              spokenText: text,
              targetDurationSeconds: round2(duration),
            },
          },
        };
      }
    }

    if (attempt === MAX_SHORTEN_ATTEMPTS) break;
    if (segment.delivery.startsWith("CONFIRMED_GOAL_CALL")) {
      // Keep the defining goal reaction rather than asking a rewrite to turn
      // it into a bland summary or dropping a one-word cry that ran too long.
      const compactCalls: Record<CommentaryLanguage, string> = {
        en: "Goal!", es: "¡Gol!", "pt-BR": "Gol!", ar: "هدف!",
      };
      const cry = attempt === 0 ? goalCry(text, language) : undefined;
      text = `${cry ? `${cry}!` : compactCalls[language]} ${protectedNames.join(". ")}`.trim();
      continue;
    }
    if (protectedNames.length && countWords(text) <= countWords(protectedNames.join(" "))) break;
    const maxWords = shortenedWordBudget(text, rawDuration, slotSeconds * MAX_TEMPO_FACTOR);
    if (maxWords < 1) break;
    try {
      const shorter = (
        await shortenCommentarySegment({ text, maxWords, personality, protectedNames, language, voiceId })
      ).trim();
      if (!shorter || countWords(shorter) >= countWords(text)) {
        const minimal = protectedNames.join(". ") + ".";
        if (!protectedNames.length || text === minimal) break;
        text = minimal;
        continue;
      }
      // The model may still ignore preservation instructions; never silently
      // ship a paid personalised clip without its names.
      text = protectedNames.every((name) => mentionsName(shorter, name))
        ? shorter
        : protectedNames.join(". ") + ".";
    } catch (error) {
      logger.warn(
        { jobId, lineIndex: index, errorName: errorName(error) },
        "Could not shorten commentary line; omitting it",
      );
      break;
    }
  }

  await rm(rawPath, { force: true }).catch(() => undefined);
  await rm(outputPath, { force: true }).catch(() => undefined);
  await writeFile(metadataPath, JSON.stringify({
    version: VOICE_CACHE_VERSION, language, voiceId, personality,
    delivery: segment.delivery, sourceText: segment.spokenText, omittedForSlot: slotSeconds,
  }));
  return { ok: false, reason: "too_long_after_shortening" };
}

async function readCachedLine(
  outputPath: string,
  metadataPath: string,
  expected: {
    language: CommentaryLanguage;
    voiceId: string;
    sourceText: string;
    slotSeconds: number;
    personality: string;
    delivery: string;
  },
): Promise<{ duration: number; spokenText: string } | null> {
  if (!(await fileExists(outputPath)) || !(await fileExists(metadataPath))) {
    return null;
  }
  try {
    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as {
      language?: string;
      version?: number;
      voiceId?: string;
      sourceText?: string;
      spokenText?: string;
      personality?: string;
      delivery?: string;
    };
    if (
      metadata.version !== VOICE_CACHE_VERSION ||
      metadata.language !== expected.language ||
      metadata.voiceId !== expected.voiceId ||
      metadata.personality !== expected.personality ||
      metadata.delivery !== expected.delivery ||
      metadata.sourceText !== expected.sourceText ||
      typeof metadata.spokenText !== "string"
    ) {
      return null;
    }
    const duration = await probeAudioDuration(outputPath);
    if (duration <= 0 || duration > expected.slotSeconds) return null;
    return { duration, spokenText: metadata.spokenText };
  } catch {
    return null;
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    const file = await stat(filePath);
    return file.isFile() && file.size > 0;
  } catch {
    return false;
  }
}

function toolStderrTail(error: unknown): string | null {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim().slice(-600);
  if (Buffer.isBuffer(stderr) && stderr.length) return stderr.toString("utf8").trim().slice(-600);
  return null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function safeFailureMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "SOURCE_CLIP_EXPIRED") return "This clip has passed its storage period. Upload it again to create commentary.";
  if (code === "SOURCE_CLIP_UNAVAILABLE") return "The original clip is no longer available. Please upload it again.";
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
  if (code === "SERVER_AUDIO_ASSETS_MISSING") {
    return "Our crowd audio is temporarily unavailable. Your payment is safe; retry shortly at no extra cost.";
  }
  if (code === "VOICE_NO_LINES_FIT") {
    return "None of the commentary lines fit this clip's timing. Try a longer clip.";
  }
  if (code === "PERSONALISATION_DID_NOT_FIT") {
    return "We could not fit all the names clearly into this clip, even after rearranging the commentary. Your original video is safe.";
  }
  if (code === "VOICE_GOAL_DID_NOT_FIT") {
    return "We could not fit a clear goal call at the right moment. Your original video is safe.";
  }
  if (code === "VOICE_TIMELINE_OVERLAP") {
    return "The commentary timing needs another try. Your original video is safe.";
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

