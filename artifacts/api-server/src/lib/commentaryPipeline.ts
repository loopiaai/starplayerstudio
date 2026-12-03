import {
  commentaryJobsTable,
  commentaryUploadsTable,
  freeClipGrantsTable,
  pool,
  db,
  type CommentarySegment,
} from "@workspace/db";
import { and, eq, inArray, lt } from "drizzle-orm";
import { access, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";
import { queueVerifiedPaidCommentaryJobs, refreshPendingCommentaryPayments } from "./commentaryPayments";
import { cleanupAbandonedGuestMedia, cleanupExpiredMedia, migrateLegacyMedia } from "./commentaryMediaLifecycle";
import { mediaExpired } from "./commentaryRetention";
import {
  ensureLocalPrivateSource,
  deletePrivateObject,
  privateObjectExists,
  uploadLocalFileToPrivateStorage,
} from "./commentaryStorage";
import { BROADCAST_VOICE_VERSION, planCrowdReactionCues } from "./broadcastAudio";
import { compactGoalPhrases, goalCry, hasCelebratoryGoalCall } from "./goalPerformance";
import { mentionsName, suppliedNames } from "./commentaryPersonalisation";
import { fitAdaptiveVoiceTracks } from "./adaptiveVoiceTracks";
import {
  crowdCuesFromTracks, goalTimesFromEvents, keyMomentTimesFromEvents, listenToFinishedClip, performCommentary, rewriteForTiming, seeClip,
  simpleCommentaryEnabled, writeCommentary,
} from "./simpleCommentary";
import { premiumListenEnabled } from "./premiumListen";
import { commentaryLanguage, type CommentaryLanguage } from "./commentaryLanguage";
import {
  analyzeFootballFrames,
  generateCommentarySegments,
  generateSpeech,
  generateSpeechWithTimestamps,
  listAvailableVoices,
  shortenCommentarySegment,
} from "./commentaryAi";
import {
  changeAudioTempo,
  extractFrames,
  measureMaxVolumeDb,
  mixNarrationIntoVideo,
  probeAudioDuration,
  probeVideo,
} from "./mediaTools";
import {
  MAX_TEMPO_FACTOR,
  acceptVoiceTempo,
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

import { commentate, recommentateToFit } from "./commentaryEngine";
import { brandLogoPath, crowdSoundPath, goalRoarPaths, seededIndex, serverAudioAssetPath, stadiumBed } from "./serverAssets";
import { RELAXED_EVENT_CONFIDENCE } from "./footballAnalysis";
import { withDeadline } from "./providerResilience";

const ROOT = path.resolve(process.cwd(), ".data", "matchday-ai");
const WORKER_POLL_MS = 2_500;
const LEASE_MS = 2 * 60 * 1000;
/** Free tries per paid clip; restarts and our own failures must never strand a customer. */
const MAX_PROCESSING_ATTEMPTS = 6;
const MIN_CONFIDENCE = 0.55;
/** Hard ceiling for one processing attempt; every provider call is also bounded. */
const JOB_ATTEMPT_DEADLINE_MS = 45 * 60 * 1000;
/** Scratch files older than this, with no active job, are swept. */
const SCRATCH_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const WORK_DIR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** After a deadline, how long the queue waits for the cancelled attempt to stop. */
const ATTEMPT_GRACE_MS = 5 * 60 * 1000;
const FAILURE_RECORD_TIMEOUT_MS = 15_000;

/** Identifies the exact claim a worker holds; stale workers cannot write. */
type JobClaim = { jobId: string; attempt: number };

let pollTimer: NodeJS.Timeout | undefined;
/**
 * Jobs whose timed-out attempt is still winding down in this process. They
 * are not re-claimed until that work settles, so late file activity in the
 * job's work folder can never overlap a successor attempt.
 */
const windingDown = new Map<string, Promise<unknown>>();

export function jobsWindingDown(): string[] {
  return [...windingDown.keys()];
}
/** Claiming is serialised; processing runs up to WORKER_CONCURRENCY clips at once. */
let pollInFlight = false;
const inFlightAttempts = new Set<string>();
/** Clips processed at once in this server. Several servers can also run safely (SKIP LOCKED claims). */
export function workerConcurrency(): number {
  const value = Number(process.env.WORKER_CONCURRENCY ?? 3);
  return Number.isInteger(value) && value >= 1 && value <= 32 ? value : 3;
}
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
      void cleanupAbandonedGuestMedia(ROOT).catch((error: unknown) => {
        logger.error({ errorName: errorName(error) }, "Unpaid guest upload cleanup failed");
      });
      void cleanupExpiredMedia(ROOT).catch((error: unknown) => {
        logger.error({ errorName: errorName(error) }, "Commentary file cleanup failed");
      });
      void sweepScratchFiles().catch((error: unknown) => {
        logger.warn({ errorName: errorName(error) }, "Scratch file sweep failed");
      });
    }, 15 * 60 * 1000);
    void sweepScratchFiles().catch(() => undefined);
    pollTimer.unref();
    cleanupTimer.unref();
    logger.info("Commentary job worker started");
  })();
}

async function pollForJob(): Promise<void> {
  if (pollInFlight || inFlightAttempts.size >= workerConcurrency()) return;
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
          AND NOT (id = ANY($2::uuid[]))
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
      RETURNING job.id, job.processing_attempts`,
      [MAX_PROCESSING_ATTEMPTS, [...jobsWindingDown(), ...inFlightAttempts]],
    );
    const row = claimed.rows[0] as { id: string; processing_attempts: number } | undefined;
    if (!row) return;
    const claim: JobClaim = { jobId: row.id, attempt: row.processing_attempts };
    inFlightAttempts.add(claim.jobId);

    void superviseAttempt(claim)
      .catch((error: unknown) => {
        logger.error({ jobId: claim.jobId, errorName: errorName(error) }, "Commentary attempt supervisor failed");
      })
      .finally(() => {
        inFlightAttempts.delete(claim.jobId);
      });
    // Fill the remaining slots straight away rather than one per poll tick.
    if (inFlightAttempts.size < workerConcurrency()) setImmediate(() => { void pollForJob(); });
  } catch (error) {
    logger.error({ errorName: errorName(error) }, "Commentary queue poll failed");
  } finally {
    pollInFlight = false;
  }
}

type Settled = { settled: true; error: unknown | null } | { settled: false };

function settleWithin(work: Promise<void>, ms: number): Promise<Settled> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ settled: false }), ms);
    timer.unref?.();
    work.then(
      () => { clearTimeout(timer); resolve({ settled: true, error: null }); },
      (error: unknown) => { clearTimeout(timer); resolve({ settled: true, error }); },
    );
  });
}

/**
 * Owns one claimed attempt: the lease heartbeat, the attempt deadline and
 * failure recording. On deadline the attempt is cancelled (its next
 * checkpoint throws), the heartbeat stops, the failure is recorded with a
 * bounded write, and the queue stays paused for a grace period so the old
 * attempt's local file work cannot overlap a successor in this process.
 * Fenced writes stop a late attempt from changing the database regardless.
 */
export async function superviseAttempt(
  claim: JobClaim,
  {
    run = processJob,
    deadlineMs = JOB_ATTEMPT_DEADLINE_MS,
    graceMs = ATTEMPT_GRACE_MS,
    recordFailureMs = FAILURE_RECORD_TIMEOUT_MS,
    heartbeatMs = 25_000,
    onFailure = handleJobFailure,
  }: {
    run?: (claim: JobClaim, signal: AbortSignal) => Promise<void>;
    deadlineMs?: number;
    graceMs?: number;
    recordFailureMs?: number;
    heartbeatMs?: number;
    onFailure?: (claim: JobClaim, error: unknown) => Promise<void>;
  } = {},
): Promise<void> {
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    if (controller.signal.aborted) return;
    void extendLease(claim).catch((error: unknown) => {
      logger.warn({ jobId: claim.jobId, errorName: errorName(error) }, "Commentary worker lease refresh failed");
    });
  }, heartbeatMs);
  heartbeat.unref?.();

  let work: Promise<void>;
  try {
    work = run(claim, controller.signal);
  } catch (error) {
    work = Promise.reject(error);
  }
  const outcome = await settleWithin(work, deadlineMs);
  let failure: unknown | null = outcome.settled ? outcome.error : new Error("JOB_ATTEMPT_DEADLINE");
  if (!outcome.settled) controller.abort(failure);
  clearInterval(heartbeat);

  if (failure) {
    try {
      await withDeadline("record-job-failure", recordFailureMs, () => onFailure(claim, failure));
    } catch (error) {
      // The lease is no longer refreshed, so recovery requeues or fails it.
      logger.error({ jobId: claim.jobId, errorName: errorName(error) }, "Could not record commentary job failure");
    }
    failure = null;
  }
  if (!outcome.settled) {
    const late = await settleWithin(work, graceMs);
    if (!late.settled) {
      logger.error({ jobId: claim.jobId }, "Timed-out commentary attempt is still running; other clips continue, this one waits");
      const settled = work.catch(() => undefined).finally(() => {
        if (windingDown.get(claim.jobId) === settled) windingDown.delete(claim.jobId);
      });
      windingDown.set(claim.jobId, settled);
    }
  }
}

async function handleJobFailure(claim: JobClaim, error: unknown): Promise<void> {
  const code = error instanceof Error ? error.message : "";
  if (code === "JOB_SUPERSEDED") {
    logger.warn({ jobId: claim.jobId, attempt: claim.attempt }, "Stale commentary worker stopped");
    return;
  }
  logger.error(
    {
      jobId: claim.jobId,
      attempt: claim.attempt,
      errorName: errorName(error),
      errorCode: code.slice(0, 200) || null,
      toolStderr: toolStderrTail(error),
    },
    "Commentary job failed",
  );
  if (code === "SHOTSTACK_RENDER_FAILED") {
    await db.update(commentaryJobsTable).set({ shotstackRenderId: null })
      .where(claimFilter(claim));
  }
  await markJobFailed(claim, safeFailureMessage(error));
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

async function processJob(claim: JobClaim, signal: AbortSignal): Promise<void> {
  const { jobId } = claim;
  const assertClaimActive = async (active: JobClaim) => {
    if (signal.aborted) throw new Error("JOB_ATTEMPT_DEADLINE");
    await assertClaimActiveInDb(active);
  };
  // Every write below is fenced to this claim (see claimFilter).
  const updateJob = (id: string, values: Partial<typeof commentaryJobsTable.$inferInsert>) =>
    updateClaimedJob({ ...claim, jobId: id }, values);
  const setStage = (id: string, stage: string, progress: number) => updateJob(id, { stage, progress });
  const assertJobStillProcessing = (_id: string) => assertClaimActive(claim);
  const reportProgress = (progress: number) => {
    void updateJob(jobId, { progress }).catch((error: unknown) => {
      logger.warn({ jobId, errorName: errorName(error) }, "Progress update skipped");
    });
  };
  try {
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

    const subject = {
      focusMode: focusMode as "team" | "player",
      playerName: loaded.job.playerName,
      teamName: loaded.job.teamName,
      playerRole: loaded.job.playerRole,
      playerCue: loaded.job.playerCue,
      focusNote: loaded.job.focusNote,
    };
    // Voice reports include text-free placedAudioTiming evidence. Keep the
    // nested object intact: workDir audio is deleted after delivery.
    const premiumReport = (report: Record<string, unknown>) => logger.info({ jobId, ...report }, "Premium commentary");
    const engineInput = () => ({
      ...subject, videoPath: sourcePath, workDir, durationSeconds: loaded.upload.durationSeconds, onReport: premiumReport,
      personality: loaded.job.personality as "professional" | "epic" | "hilarious" | "savage",
      language: commentaryLanguage(loaded.job.language), voiceId: loaded.job.voiceId,
    });
    if (engineEnabled() && (loaded.job.stage === "analysis" || loaded.job.stage === "commentary" ||
      loaded.job.events.length === 0 || loaded.job.segments.length === 0) && !loaded.job.shotstackRenderId) {
      // THE ENGINE: Gemini watches and commentates in one step (Claude's version and Gemini's pick optional).
      await setStage(jobId, "analysis", 10);
      const { events, segments } = await commentate(engineInput());
      await updateJob(jobId, { events, segments, stage: "voice", progress: 42 });
      loaded = await requireJob(jobId);
    }
    if (simpleCommentaryEnabled() && (loaded.job.stage === "analysis" || loaded.job.events.length === 0)) {
      // SEE: Gemini watches the clip after payment.
      await setStage(jobId, "analysis", 10);
      const events = await seeClip({
        ...subject, videoPath: sourcePath, workDir,
        durationSeconds: loaded.upload.durationSeconds, onReport: premiumReport,
        personality: loaded.job.personality as "professional" | "epic" | "hilarious" | "savage",
        language: commentaryLanguage(loaded.job.language), voiceId: loaded.job.voiceId,
      });
      await updateJob(jobId, { events, stage: "commentary", progress: 34 });
      loaded = await requireJob(jobId);
    }
    if (loaded.job.stage === "analysis" || loaded.job.events.length === 0) {
      await setStage(jobId, "analysis", 10);
      const frames = await extractFrames(
        sourcePath,
        path.join(workDir, "frames"),
      );
      let events: typeof loaded.job.events;
      try {
        events = await analyzeFootballFrames(
        frames,
        loaded.upload.durationSeconds,
        (completed, total) => {
          reportProgress(10 + Math.round((completed / Math.max(total, 1)) * 22));
        },
        {
          focusMode,
          playerName: loaded.job.playerName,
          teamName: loaded.job.teamName,
          playerRole: loaded.job.playerRole as "goalkeeper" | "defender" | "midfielder" | "forward" | "unspecified" | null,
          playerCue: loaded.job.playerCue,
          focusNote: loaded.job.focusNote,
        },
        undefined,
        signal,
      );
      } catch (error) {
        if (signal.aborted || !loaded.upload.footballCheck?.passed ||
          !loaded.upload.footballCheck.events.length) throw error;
        events = loaded.upload.footballCheck.events;
        logger.warn({ jobId, errorName: errorName(error) },
          "Detailed analysis unavailable; using verified pre-payment observations");
      }
      if (events.length === 0) {
        // The customer paid after a successful pre-payment check. Narrate the
        // moments that check actually saw rather than refusing the clip.
        events = loaded.upload.footballCheck?.passed ? loaded.upload.footballCheck.events : [];
        if (events.length) {
          logger.warn({ jobId, events: events.length }, "Detailed analysis empty; using pre-payment check events");
        }
      }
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
      // WRITE: Claude writes one connected script from the timeline.
      const segments = simpleCommentaryEnabled() ? await writeCommentary({
        ...subject,
        events: loaded.job.events,
        durationSeconds: loaded.upload.durationSeconds,
        personality: loaded.job.personality as "professional" | "epic" | "hilarious" | "savage",
        language: commentaryLanguage(loaded.job.language),
        voiceId: loaded.job.voiceId,
        onReport: premiumReport,
        videoPath: sourcePath, workDir,
      }) : await generateCommentarySegments({
        language: commentaryLanguage(loaded.job.language),
        voiceId: loaded.job.voiceId,
        events: commentaryEvents(loaded.job.events),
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

      const personality = loaded.job.personality as "professional" | "epic" | "hilarious" | "savage";
      const language = commentaryLanguage(loaded.job.language);
      // VOICE: one take → one rewrite with measured timings → line by line (max 3 generations).
      const audioTracks = simpleCommentaryEnabled() ? await performCommentary({
        ...subject,
        segments: loaded.job.segments,
        events: loaded.job.events,
        clipDuration: loaded.upload.durationSeconds,
        workDir, voiceId: loaded.job.voiceId, personality, language,
        synthesize: async (request) => {
          await assertClaimActive(claim);
          return generateSpeechWithTimestamps(request);
        },
        // Customers: line by line (the approved reference path).
        voicePath: "line-by-line",
        rewrite: (previous, notes) => engineEnabled()
          ? recommentateToFit({ ...engineInput(), previous, notes, events: loaded.job.events })
          : rewriteForTiming({
            ...subject, previous, notes, events: loaded.job.events,
            durationSeconds: loaded.upload.durationSeconds, personality, language,
            voiceId: loaded.job.voiceId, onReport: premiumReport, videoPath: sourcePath, workDir,
          }),
        // The engine adapts instead of failing: three fits with the measured timings, then a relaxed last pass.
        ...(engineEnabled() ? { fitRewrites: 3, relaxedFinal: true, requireNames: false } : {}),
        onNewScript: async (segments) => { await updateJob(jobId, { segments }); },
        probeDuration: probeAudioDuration,
        changeTempo: changeAudioTempo,
        measureLoudness: measureMaxVolumeDb,
        onReport: premiumReport,
      }).then(result => result.tracks).catch(async (error: unknown) => {
        // Essential calls could not be performed on time: a free retry must
        // write a fresh script, not re-voice the same one.
        if (error instanceof Error && error.message.startsWith("PREMIUM_REQUIRED_CALL")) {
          await updateJob(jobId, { segments: [], stage: "commentary" }).catch(() => undefined);
        }
        throw error;
      }) : await makeAudioTracks({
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
        checkActive: () => assertClaimActive(claim),
        onProgress: async (completed, total) => reportProgress(45 + Math.round(completed / Math.max(total, 1) * 20)),
      });

      // Premium: the crowd follows the football (confirmed goals and key
      // moments from the analysis) and the commentator's own cues. The real
      // length of each voiced line tells it when the goal call has finished.
      const premiumCues = simpleCommentaryEnabled()
        ? crowdCuesFromTracks(
          await Promise.all(audioTracks.map(async (track) => ({
            ...track, durationSeconds: await probeAudioDuration(track.path).catch(() => undefined),
          }))),
          loaded.upload.durationSeconds,
          goalTimesFromEvents(loaded.job.events),
          keyMomentTimesFromEvents(loaded.job.events, subject),
        )
        : [];
      const bed = stadiumBed();
      const roars = goalRoarPaths();
      // The free first clip carries our logo; a paid clip never does. Decided
      // here from the server's own record of the free offer, never the browser.
      const freeClip = (await db.select({ id: freeClipGrantsTable.id }).from(freeClipGrantsTable)
        .where(eq(freeClipGrantsTable.jobId, jobId)).limit(1)).length > 0;
      await mixNarrationIntoVideo({
        videoPath: sourcePath,
        audioTracks,
        outputPath: mixedVideoPath,
        durationSeconds: loaded.upload.durationSeconds,
        ambiencePath: bed.path,
        ambienceSteady: bed.steady,
        // Each clip starts somewhere different in the bed loop (same clip, same start).
        ambienceStartSeconds: bed.steady ? seededIndex(`${jobId}:bed`, 40) : 0,
        brandLogoPath: freeClip ? brandLogoPath() ?? undefined : undefined,
        reactionTracks: premiumCues.length
          ? premiumCues.map((cue, index) => ({
            ...cue,
            path: cue.kind === "cheer" ? serverAudioAssetPath("crowdReaction")
              : cue.kind === "roar" ? roars[seededIndex(`${jobId}:roar:${index}`, roars.length)]
              : crowdSoundPath(cue.kind),
          }))
          : planCrowdReactionCues(
            loaded.job.events,
            loaded.upload.durationSeconds,
          ).map((cue) => ({
            ...cue,
            path: serverAudioAssetPath("crowdReaction"),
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
        if (loaded.job.shotstackSourceId) await deleteShotstackSource(loaded.job.shotstackSourceId);
        ingested = await uploadSourceToShotstack(mixedVideoPath, async () => {
          await assertJobStillProcessing(jobId);
        });
        await updateJob(jobId, { shotstackSourceId: ingested.sourceId });
      }
      // The ingested copy must outlive transient poll failures: a resumed
      // attempt re-polls the same render, which still reads this source.
      const sourceId = ingested?.sourceId ?? loaded.job.shotstackSourceId;
      const releaseSource = async () => {
        if (!sourceId) return;
        await deleteShotstackSource(sourceId);
        await updateJob(jobId, { shotstackSourceId: null }).catch(() => undefined);
      };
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
      } catch (error) {
        // Only a final render outcome releases the source.
        const code = error instanceof Error ? error.message : "";
        if (code === "SHOTSTACK_RENDER_FAILED" || code === "SHOTSTACK_RENDER_REJECTED") {
          await releaseSource();
        }
        throw error;
      }
      await releaseSource();

      await assertJobStillProcessing(jobId);
      await setStage(jobId, "delivery", 93);
      let resultObjectPath = loaded.job.resultObjectPath;
      let resultPath: string | null = null;
      if (!resultObjectPath || !(await privateObjectExists(resultObjectPath))) {
        resultPath = await downloadShotstackOutput(remoteOutputUrl, jobId, { signal });
        // FINAL CHECK on the exact file the customer will receive.
        if (simpleCommentaryEnabled() && premiumListenEnabled()) {
          const verdict = await listenToFinishedClip(resultPath, workDir, loaded.job.segments,
            suppliedNames(loaded.job.playerName, loaded.job.teamName));
          logger.info({ jobId, pass: verdict?.pass ?? null, problems: verdict?.problems ?? null,
            transcript: verdict?.transcript ?? null }, "Premium final check");
          // With the engine the final listen is a report, never a reason to redo a clip.
          if (verdict && !verdict.pass && !engineEnabled()) {
            await rm(resultPath, { force: true }).catch(() => undefined);
            // A free retry writes a fresh script and renders again.
            await updateJob(jobId, { segments: [], stage: "commentary", shotstackRenderId: null }).catch(() => undefined);
            throw new Error("PREMIUM_FINAL_CHECK_FAILED");
          }
        }
        try {
          await assertJobStillProcessing(jobId);
          resultObjectPath = await uploadLocalFileToPrivateStorage(
            resultPath, loaded.job.ownerId, "video/mp4", "rendered", signal,
          );
        } catch (error) {
          await rm(resultPath, { force: true }).catch(() => undefined);
          throw error;
        }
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
    // Nothing to release: in-flight tracking is owned by pollForJob.
  }
}

const VOICE_CACHE_VERSION = BROADCAST_VOICE_VERSION;

/** The simple engine (default with premium commentary). COMMENTARY_ENGINE=off returns to the staged flow. */
function engineEnabled(env = process.env): boolean {
  return simpleCommentaryEnabled() && env.COMMENTARY_ENGINE?.trim().toLowerCase() !== "off";
}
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
  checkActive,
  onProgress,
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
  checkActive: () => Promise<void>;
  onProgress?: (completed: number, total: number) => Promise<void>;
}): Promise<Array<{ path: string; startSeconds: number; segment: CommentarySegment }>> {
  const { lines: fitted, omitted, recovered, degraded } = await fitAdaptiveVoiceTracks({
    segments, clipDuration, requiredNames, primaryPlayerName, language, voiceId, events, onProgress,
    fit: async (slot, protectedNames) => {
      await checkActive();
      return fitLineToSlot({ language, jobId, workDir, slot, voiceId, personality, protectedNames, checkActive });
    },
  });

  // Measured production diagnostics, never marketed as a listening score.
  const speechSeconds = fitted.reduce((total, line) => total + line.duration, 0);
  let cursor = 0;
  let longestGapSeconds = 0;
  for (const line of fitted) {
    longestGapSeconds = Math.max(longestGapSeconds, line.segment.startSeconds - cursor);
    cursor = line.segment.startSeconds + line.duration;
  }
  longestGapSeconds = Math.max(longestGapSeconds, clipDuration - cursor);
  logger.info({ jobId, speechRatio: Number((speechSeconds / clipDuration).toFixed(3)),
    longestGapSeconds: Number(longestGapSeconds.toFixed(2)), omitted: omitted.length, recovered,
    goalCalls: fitted.filter(line => line.segment.delivery.startsWith("CONFIRMED_GOAL_CALL")).length },
  "Measured commentary coverage");

  if (omitted.length > 0 || degraded.length > 0) {
    logger.warn(
      { jobId, omitted, degraded, kept: fitted.length, total: segments.length, recovered },
      "Voice timing adapted; spoken names verified, goal omissions listed in degradation",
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
 * 1. synthesize as written; 2. gentle speed-up (≤8%);
 * 3. rewrite shorter using the voice's measured pace, then repeat;
 * 4. at the final recovery only, allow up to 18% speed-up;
 * 5. omit the line rather than failing the whole clip.
 */
export async function fitLineToSlot({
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
  const reservePath = path.join(workDir, `speech-${index}-reserve.mp3`);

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
  let lastResort: { text: string; tempo: number } | null = null;
  const finishTake = async (spokenText: string, tempo: number): Promise<FittedLine | null> => {
    if (tempo === 1) {
      await rename(rawPath, outputPath);
    } else {
      await changeAudioTempo(rawPath, outputPath, tempo);
      await rm(rawPath, { force: true });
    }
    const duration = await probeAudioDuration(outputPath);
    if (!(duration > 0 && duration <= slotSeconds)) return null;
    await writeFile(metadataPath, JSON.stringify({
      version: VOICE_CACHE_VERSION, language, voiceId, personality,
      delivery: segment.delivery, sourceText: segment.spokenText, spokenText,
    }));
    await rm(reservePath, { force: true }).catch(() => undefined);
    return {
      path: outputPath, duration,
      segment: { ...segment, spokenText, targetDurationSeconds: round2(duration) },
    };
  };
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
      // Keep a viable take before attempting rewrites. A one-word call, a
      // names-only line or an unavailable rewriter must not skip the final
      // recovery option or require another billable synthesis.
      await copyFile(rawPath, reservePath);
      lastResort = { text, tempo };
    }
    if (acceptVoiceTempo(tempo, attempt === MAX_SHORTEN_ATTEMPTS ||
      segment.delivery.startsWith("CONFIRMED_GOAL_CALL")) && tempo !== null) {
      const value = await finishTake(text, tempo);
      if (value) return { ok: true, value };
    }

    if (attempt === MAX_SHORTEN_ATTEMPTS) break;
    if (segment.delivery.startsWith("CONFIRMED_GOAL_CALL")) {
      // Remove incidental whole phrases before reducing a defining celebration
      // to a cry and disconnected names. Use the measured voice pace, not the
      // script's guessed duration, and keep the same bounded fitting ladder.
      const maxWords = shortenedWordBudget(text, rawDuration, slotSeconds);
      const phrased = compactGoalPhrases(text, language, maxWords, protectedNames);
      if (phrased) {
        text = phrased;
        continue;
      }
      if (maxWords >= countWords(protectedNames.join(" ")) + 4) {
        try {
          const shorter = (await shortenCommentarySegment({
            text, maxWords, personality, protectedNames, language, voiceId, preserveGoalCall: true,
          })).trim();
          if (shorter && countWords(shorter) < countWords(text) &&
            protectedNames.every(name => mentionsName(shorter, name)) && goalCry(shorter, language) &&
            (!hasCelebratoryGoalCall(text, language) || hasCelebratoryGoalCall(shorter, language))) {
            text = shorter;
            continue;
          }
        } catch (error) {
          logger.warn({ jobId, lineIndex: index, errorName: errorName(error) },
            "Could not compact goal phrasing; using bounded goal recovery");
        }
      }
      // Emergency fallback for genuinely tiny windows or unavailable rewrites,
      // not the first response to an over-written goal paragraph.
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

  if (lastResort) {
    await checkActive();
    await copyFile(reservePath, rawPath);
    const value = await finishTake(lastResort.text, lastResort.tempo);
    if (value) return { ok: true, value };
  }
  await rm(reservePath, { force: true }).catch(() => undefined);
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

/** Rows this worker may write: same job, still processing, same attempt. */
function claimFilter(claim: JobClaim) {
  return and(
    eq(commentaryJobsTable.id, claim.jobId),
    eq(commentaryJobsTable.status, "processing"),
    eq(commentaryJobsTable.processingAttempts, claim.attempt),
  );
}

async function claimLostError(jobId: string): Promise<Error> {
  const [job] = await db.select({ id: commentaryJobsTable.id })
    .from(commentaryJobsTable).where(eq(commentaryJobsTable.id, jobId)).limit(1);
  return new Error(job ? "JOB_SUPERSEDED" : "JOB_DELETED");
}

async function assertClaimActiveInDb(claim: JobClaim): Promise<void> {
  const [job] = await db
    .select({ id: commentaryJobsTable.id })
    .from(commentaryJobsTable)
    .where(claimFilter(claim))
    .limit(1);
  if (!job) throw await claimLostError(claim.jobId);
}

export async function updateClaimedJob(
  claim: JobClaim,
  values: Partial<typeof commentaryJobsTable.$inferInsert>,
): Promise<void> {
  const [updated] = await db
    .update(commentaryJobsTable)
    .set({
      updatedAt: new Date(),
      leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      ...values,
    })
    .where(claimFilter(claim))
    .returning({ id: commentaryJobsTable.id });
  if (!updated) throw await claimLostError(claim.jobId);
}

async function extendLease(claim: JobClaim): Promise<void> {
  await db
    .update(commentaryJobsTable)
    .set({ leaseExpiresAt: new Date(Date.now() + LEASE_MS) })
    .where(claimFilter(claim));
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

async function markJobFailed(claim: JobClaim, message: string): Promise<void> {
  await db
    .update(commentaryJobsTable)
    .set({
      status: "failed",
      leaseExpiresAt: null,
      errorMessage: message,
      updatedAt: new Date(),
    })
    .where(claimFilter(claim));
}

/** Events used for script writing: confident ones, else the relaxed set. */
function commentaryEvents(events: import("@workspace/db").SportEvent[]) {
  const confident = events.filter((event) => event.confidence >= MIN_CONFIDENCE);
  return confident.length
    ? confident
    : events.filter((event) => event.confidence >= RELAXED_EVENT_CONFIDENCE);
}

async function removeIfOlder(target: string, maxAgeMs: number): Promise<void> {
  try {
    const info = await stat(target);
    if (Date.now() - info.mtimeMs > maxAgeMs) await rm(target, { recursive: true, force: true });
  } catch { /* Already gone. */ }
}

/**
 * Local `.data` is a disposable cache: sources and results live in object
 * storage. Remove abandoned scratch files so disk use stays bounded.
 */
export async function sweepScratchFiles(root = ROOT): Promise<void> {
  for (const folder of ["renders", "upload-checks", "prechecks"]) {
    const dir = path.join(root, folder);
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) await removeIfOlder(path.join(dir, name), SCRATCH_MAX_AGE_MS);
  }
  const workRoot = path.join(root, "work");
  const workIds = (await readdir(workRoot).catch(() => [] as string[]))
    .filter((name) => /^[0-9a-f-]{36}$/i.test(name));
  if (!workIds.length) return;
  const live = await db.select({ id: commentaryJobsTable.id, status: commentaryJobsTable.status })
    .from(commentaryJobsTable).where(inArray(commentaryJobsTable.id, workIds));
  const statusById = new Map(live.map((job) => [job.id, job.status]));
  for (const id of workIds) {
    const status = statusById.get(id);
    if (status === "processing" || status === "queued") continue;
    const target = path.join(workRoot, id);
    // Completed/deleted jobs need no cache; failed ones keep theirs for a
    // free retry until the work folder goes stale.
    if (!status || status === "completed") await rm(target, { recursive: true, force: true });
    else await removeIfOlder(target, WORK_DIR_MAX_AGE_MS);
  }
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
  if (code === "JOB_ATTEMPT_DEADLINE") {
    return "A service took too long to respond. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "NO_VERIFIED_FOOTBALL_ACTION") {
    return "No clear football action could be verified. Try a clip with more visible play.";
  }
  if (code === "NO_COMMENTARY_SEGMENTS") {
    return "The commentary needs another take. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "ELEVENLABS_VOICE_NOT_AVAILABLE") {
    return "That commentator voice is temporarily unavailable. Please pick another voice and try again.";
  }
  if (code === "ELEVENLABS_VOICES_PERMISSION_MISSING") {
    return "Our commentator voices are temporarily unavailable. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "SIGNED_MEDIA_DELIVERY_NOT_CONFIGURED") {
    return "Our video studio is temporarily unavailable. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code.startsWith("ELEVENLABS_HTTP_")) {
    return "The commentator's voice hit a snag. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code.startsWith("SHOTSTACK_HTTP_") || code.startsWith("SHOTSTACK_")) {
    return "Your video hit a snag while it was being finished. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "SERVER_AUDIO_ASSETS_MISSING") {
    return "Our crowd audio is temporarily unavailable. Your payment is safe; retry shortly at no extra cost.";
  }
  if (code === "NOT_FOOTBALL") {
    return "We couldn't find football play in this clip, so we couldn't create commentary. Please upload a football clip.";
  }
  if (code === "PREMIUM_SCRIPT_CHECK_FAILED" || code.startsWith("PREMIUM_REQUIRED_CALL") || code === "PREMIUM_FINAL_CHECK_FAILED") {
    return "We couldn't make this commentary perfect, so we haven't delivered it. Your payment is safe; tap Try again at no extra cost for a fresh take.";
  }
  if (code === "VOICE_NO_LINES_FIT") {
    return "The commentary needs another take to fit this clip. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "PERSONALISATION_DID_NOT_FIT") {
    return "The commentary needs another take to fit the names in clearly. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "VOICE_GOAL_DID_NOT_FIT") {
    return "The goal call needs another take to land on the moment. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code === "VOICE_TIMELINE_OVERLAP") {
    return "The commentary timing needs another take. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code.startsWith("VOICE_") || code.startsWith("COMMENTARY_")) {
    return "The commentary needs another take. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code.startsWith("GEMINI_") || code.startsWith("MODEL_")) {
    return "Our commentators couldn't watch this clip just now. Your payment is safe; tap Try again at no extra cost.";
  }
  if (code.startsWith("ANTHROPIC_")) {
    return "Our commentators couldn't finish this one just now. Your payment is safe; tap Try again at no extra cost.";
  }
  return "Your video stopped before it was finished. Your payment is safe; tap Try again at no extra cost.";
}

