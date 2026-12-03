import {
  CompleteCommentaryUploadParams,
  CompleteCommentaryUploadResponse,
  CreateCommentaryCheckoutResponse,
  CreateCommentaryJobBody,
  CreateCommentaryJobResponse,
  DeleteCommentaryJobParams,
  GetCommentaryJobParams,
  GetCommentaryJobResponse,
  GetCommentarySummaryResponse,
  ListCommentaryJobsQueryParams,
  ListCommentaryJobsResponse,
  ListCommentaryVoicesResponse,
  RenameCommentaryJobBody,
  RenameCommentaryJobParams,
  RetryCommentaryJobParams,
  RetryCommentaryJobResponse,
  RequestCommentaryUploadBody,
  RequestCommentaryUploadResponse,
} from "@workspace/api-zod";
import {
  commentaryJobsTable,
  commentaryUploadIntentsTable,
  commentaryUploadsTable,
  db,
} from "@workspace/db";
import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import { limitUploadStarts, requireAuth, resolveOwner } from "../middlewares/requireAuth";
import { clearGuestCookie, createRateLimiter, guestUserId, readGuestToken } from "../lib/guestSession";
import { claimGuestClips } from "../lib/guestClaim";
import { freeClipAvailable, freeClipLaunchAt, freeClipOfferOpen, normaliseEmailKey, reserveFreeClip } from "../lib/freeClip";
import { clerkAccountFacts } from "../lib/clerkEmail";
import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  listAvailableVoices,
} from "../lib/commentaryAi";
import { normalizeStoryFocus } from "../lib/commentaryFocus";
import { deleteOwnedJobMedia } from "../lib/commentaryMediaLifecycle";
import { mediaExpired, retentionCutoff } from "../lib/commentaryRetention";
import { getMatchdayDataRoot } from "../lib/commentaryPipeline";
import { probeVideo } from "../lib/mediaTools";
import { describeUploadFailure, type UploadValidationStage } from "../lib/commentaryUploadErrors";
import { sendPrivateObject } from "../lib/servePrivateMedia";
import {
  createPrivateUploadUrl,
  deletePrivateObject,
  downloadPrivateObject,
  getPrivateObjectMetadata,
  uploadLocalFileToPrivateStorage,
} from "../lib/commentaryStorage";
import { voiceCatalogue } from "../lib/voiceCatalogue";
import { createOrReuseCommentaryCheckout } from "../lib/commentaryPayments";

const router = Router();
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_DIMENSION = 3840;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const allowedExtensions = new Set([".mp4", ".mov", ".m4v"]);
const allowedMimeTypes = new Set([
  "video/mp4",
  "video/quicktime",
  "video/x-m4v",
]);

let voiceCache: { expiresAt: number; voices: Awaited<ReturnType<typeof listAvailableVoices>> } | null =
  null;

// Abuse control for open (no-account) uploads. The per-address and new-guest
// limits run before any identity is created (limitUploadStarts, resolveOwner).
const uploadsPerOwner = createRateLimiter(10, 60 * 60 * 1000);

router.post(
  "/commentary-jobs/uploads/request",
  limitUploadStarts,
  resolveOwner("create"),
  async (request, response) => {
    if (!uploadsPerOwner.allow(authenticatedOwner(request))) {
      response.status(429).json({ message: "You've uploaded a lot of clips in a short time. Please wait a little and try again." });
      return;
    }
    const parsed = RequestCommentaryUploadBody.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ message: "Choose an MP4 or MOV video under 100 MB." });
      return;
    }

    const fileName = path.basename(parsed.data.name).slice(0, 180);
    const extension = path.extname(fileName).toLowerCase();
    if (
      !allowedExtensions.has(extension) ||
      !allowedMimeTypes.has(parsed.data.contentType)
    ) {
      response.status(400).json({ message: "Upload an MP4 or MOV video file." });
      return;
    }

    try {
      const [recent] = await db.select({ count: sql<number>`count(*)::int` })
        .from(commentaryUploadIntentsTable)
        .where(and(
          eq(commentaryUploadIntentsTable.ownerId, authenticatedOwner(request)),
          gt(commentaryUploadIntentsTable.createdAt, new Date(Date.now() - 30 * 60 * 1000)),
        ));
      if ((recent?.count ?? 0) >= 10) {
        response.status(429).json({ message: "Too many uploads. Please wait before uploading again." });
        return;
      }
      const { uploadURL, objectPath } = await createPrivateUploadUrl();
      const [intent] = await db
        .insert(commentaryUploadIntentsTable)
        .values({
          ownerId: authenticatedOwner(request),
          objectPath,
          fileName,
          mimeType: parsed.data.contentType,
          sizeBytes: parsed.data.size,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        })
        .returning({ id: commentaryUploadIntentsTable.id });
      if (!intent) throw new Error("COMMENTARY_UPLOAD_INTENT_INSERT_FAILED");

      response.json(
        RequestCommentaryUploadResponse.parse({
          uploadId: intent.id,
          uploadURL,
        }),
      );
    } catch (error) {
      request.log.error(
        { errorName: getErrorName(error) },
        "Could not create a private video upload",
      );
      response.status(503).json({ message: "Private video storage is temporarily unavailable. Try again." });
    }
  },
);

router.post(
  "/commentary-jobs/uploads/:uploadId/complete",
  resolveOwner("required"),
  async (request, response) => {
    const params = CompleteCommentaryUploadParams.safeParse(request.params);
    if (!params.success) {
      response.status(404).json({ message: "Upload session not found." });
      return;
    }

    const [registered] = await db.select().from(commentaryUploadsTable)
      .where(and(
        eq(commentaryUploadsTable.id, params.data.uploadId),
        eq(commentaryUploadsTable.ownerId, authenticatedOwner(request)),
      )).limit(1);
    if (registered && !mediaExpired(registered.createdAt)) {
      response.status(201).json(CompleteCommentaryUploadResponse.parse({
        uploadId: registered.id, ...registered,
      }));
      return;
    }

    const [intent] = await db
      .select()
      .from(commentaryUploadIntentsTable)
      .where(
        and(
          eq(commentaryUploadIntentsTable.id, params.data.uploadId),
          eq(commentaryUploadIntentsTable.ownerId, authenticatedOwner(request)),
          eq(commentaryUploadIntentsTable.status, "pending"),
          gt(commentaryUploadIntentsTable.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (!intent) {
      response.status(404).json({ message: "Upload session expired. Choose the clip again." });
      return;
    }

    const temporaryDirectory = path.join(getMatchdayDataRoot(), "upload-checks");
    const temporaryPath = path.join(
      temporaryDirectory,
      `${intent.id}-${randomUUID()}${path.extname(intent.fileName).toLowerCase()}`,
    );
    let sealedPath: string | null = null;
    let validationStage: UploadValidationStage = "metadata";
    try {
      const metadata = await getPrivateObjectMetadata(intent.objectPath);
      const actualSize = Number(metadata.size);
      if (
        !Number.isSafeInteger(actualSize) ||
        actualSize < 1 ||
        actualSize > MAX_UPLOAD_BYTES ||
        actualSize !== intent.sizeBytes ||
        metadata.contentType !== intent.mimeType
      ) {
        await discardUploadIntent(intent.id, intent.objectPath);
        response.status(422).json({ message: "The uploaded file did not match the selected video. Choose it again." });
        return;
      }

      await mkdir(temporaryDirectory, { recursive: true });
      validationStage = "download";
      await downloadPrivateObject(intent.objectPath, temporaryPath, intent.sizeBytes);
      if ((await stat(temporaryPath)).size !== intent.sizeBytes) {
        throw new Error("PRIVATE_MEDIA_SIZE_MISMATCH");
      }
      validationStage = "probe";
      const media = await probeVideo(temporaryPath);
      if (media.durationSeconds < 10 || media.durationSeconds > 30) {
        await discardUploadIntent(intent.id, intent.objectPath);
        response.status(422).json({ message: "The clip must be between 10 and 30 seconds long." });
        return;
      }
      if (media.width > MAX_DIMENSION || media.height > MAX_DIMENSION) {
        await discardUploadIntent(intent.id, intent.objectPath);
        response.status(422).json({ message: "The clip must be 4K or smaller." });
        return;
      }

      // Never use the staged object as the durable source: its PUT URL can be
      // reused until it expires. Persist only the exact bytes we just probed.
      validationStage = "seal";
      sealedPath = await uploadLocalFileToPrivateStorage(
        temporaryPath, intent.ownerId, intent.mimeType, "sources",
      );
      validationStage = "save";
      const upload = await db.transaction(async (tx) => {
        // Serialize duplicate completion and invalidation without ever trusting
        // a caller-supplied path. All expensive validation happened beforehand.
        const [current] = await tx.select().from(commentaryUploadIntentsTable)
          .where(eq(commentaryUploadIntentsTable.id, intent.id)).for("update");
        if (!current || current.status !== "pending" || current.expiresAt <= new Date()) return undefined;
        const [inserted] = await tx
          .insert(commentaryUploadsTable)
          .values({
            id: intent.id,
            // The owner read under the row lock, not the earlier copy: if the
            // guest signed in and their clips were claimed meanwhile, the
            // upload belongs to the account (claiming locks the same rows).
            ownerId: current.ownerId,
            fileName: intent.fileName,
            mimeType: intent.mimeType,
            sizeBytes: actualSize,
            sourcePath: null,
            sourceObjectPath: sealedPath,
            durationSeconds: media.durationSeconds,
            width: media.width,
            height: media.height,
            frameRate: media.frameRate,
          })
          .onConflictDoNothing({ target: commentaryUploadsTable.id })
          .returning();
        if (inserted) {
          await tx.update(commentaryUploadIntentsTable).set({ status: "completed" })
            .where(eq(commentaryUploadIntentsTable.id, intent.id));
        }
        return inserted;
      });
      if (!upload) {
        await deletePrivateObject(sealedPath);
        sealedPath = null;
        // Authorised above against this intent; the upload may since have been
        // claimed into the signed-in account, so look it up by id.
        const [existing] = await db.select().from(commentaryUploadsTable)
          .where(eq(commentaryUploadsTable.id, intent.id)).limit(1);
        if (!existing) throw new Error("COMMENTARY_UPLOAD_INSERT_FAILED");
        response.status(201).json(CompleteCommentaryUploadResponse.parse({
          uploadId: existing.id, ...existing,
        }));
        return;
      }
      sealedPath = null; // Database now owns the immutable object.
      // Keep the staged path recorded until the PUT capability expires.

      response.status(201).json(
        CompleteCommentaryUploadResponse.parse({
          uploadId: upload.id,
          fileName: upload.fileName,
          durationSeconds: upload.durationSeconds,
          width: upload.width,
          height: upload.height,
          frameRate: upload.frameRate,
        }),
      );
    } catch (error) {
      if (sealedPath) {
        await deletePrivateObject(sealedPath).catch(() => undefined);
      }
      const failure = describeUploadFailure(error, validationStage);
      request.log.error(failure.log, "Could not validate private commentary upload");
      response.status(failure.status).json({ message: failure.message });
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  },
);

router.get("/commentary-voices", async (request, response) => {
  try {
    const voices = await getVoices();
    response.json(ListCommentaryVoicesResponse.parse({ voices }));
  } catch (error) {
    request.log.error(
      { errorName: getErrorName(error) },
      "Could not list connected commentary voices",
    );
    response.status(502).json({
      message:
        error instanceof Error &&
        error.message === "ELEVENLABS_VOICES_PERMISSION_MISSING"
          ? "ElevenLabs denied voice access. Update the connected key with voices_read permission."
          : "Could not load voices from the connected ElevenLabs account.",
    });
  }
});

router.get("/commentary-jobs/summary", resolveOwner("optional"), async (request, response) => {
  if (!request.dbUser) {
    response.json(GetCommentarySummaryResponse.parse({
      totalJobs: 0, completedJobs: 0, failedJobs: 0, activeJobs: 0, averageGenerationSeconds: null,
    }));
    return;
  }
  const rows = await db
    .select({
      status: commentaryJobsTable.status,
      startedAt: commentaryJobsTable.startedAt,
      completedAt: commentaryJobsTable.completedAt,
    })
    .from(commentaryJobsTable)
    .where(eq(commentaryJobsTable.ownerId, authenticatedOwner(request)));

  const completed = rows.filter((row) => row.status === "completed");
  const generationTimes = completed
    .filter((row) => row.startedAt && row.completedAt)
    .map((row) => row.completedAt!.getTime() - row.startedAt!.getTime())
    .filter((milliseconds) => milliseconds >= 0);
  const summary = {
    totalJobs: rows.length,
    completedJobs: completed.length,
    failedJobs: rows.filter((row) => row.status === "failed").length,
    activeJobs: rows.filter((row) =>
      row.status === "queued" || row.status === "processing",
    ).length,
    averageGenerationSeconds:
      generationTimes.length === 0
        ? null
        : Math.round(
            generationTimes.reduce((sum, milliseconds) => sum + milliseconds, 0) /
              generationTimes.length /
              1000,
          ),
  };
  response.json(GetCommentarySummaryResponse.parse(summary));
});

router.get("/commentary-jobs", resolveOwner("optional"), async (request, response) => {
  const query = ListCommentaryJobsQueryParams.parse(request.query);
  if (!request.dbUser) {
    response.json(ListCommentaryJobsResponse.parse({ jobs: [] }));
    return;
  }
  const rows = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(and(
      eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
      gt(commentaryUploadsTable.createdAt, retentionCutoff()),
    ))
    .orderBy(desc(commentaryJobsTable.createdAt))
    .limit(query.limit);

  const jobs = await Promise.all(
    rows.map(({ job, upload }) => serializeJob(job, upload)),
  );
  response.json(ListCommentaryJobsResponse.parse({ jobs }));
});

router.post("/commentary-jobs", resolveOwner("required"), async (request, response) => {
  let body: ReturnType<typeof CreateCommentaryJobBody.parse>;
  try {
    body = CreateCommentaryJobBody.parse(request.body);
  } catch {
    response.status(400).json({
      message: "Choose a story focus, enter the required names, choose a voice, and confirm clip rights.",
    });
    return;
  }
  const focus = normalizeStoryFocus(body);
  if (!focus) {
    response.status(400).json({
      message: body.focusMode === "player"
        ? "Player and team names are required for a player spotlight."
        : "A team or club name is required for every clip.",
    });
    return;
  }
  if (!isUuid(body.uploadId)) {
    response.status(400).json({ message: "The uploaded clip was not found." });
    return;
  }

  const [upload] = await db
    .select()
    .from(commentaryUploadsTable)
    .where(
      and(
        eq(commentaryUploadsTable.id, body.uploadId),
        eq(commentaryUploadsTable.ownerId, authenticatedOwner(request)),
      ),
    )
    .limit(1);
  if (!upload || mediaExpired(upload.createdAt)) {
    response.status(404).json({ message: "The uploaded clip is no longer available." });
    return;
  }

  const [existing] = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(
      and(
        eq(commentaryJobsTable.uploadId, upload.id),
        eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
        sql`${commentaryJobsTable.parentJobId} IS NULL`,
      ),
    )
    .limit(1);
  if (existing) {
    if (existing.job.status === "awaiting_payment" || existing.job.status === "awaiting_signup") {
      try {
        response.json(CreateCommentaryJobResponse.parse(
          await startOrCheckout(existing.job, existing.upload, request),
        ));
      } catch (error) {
        request.log.error(
          { errorName: getErrorName(error) },
          "Could not create Stripe Checkout for commentary job",
        );
        response.status(checkoutErrorStatus(error)).json({ message: checkoutErrorMessage(error) });
      }
      return;
    }
    response.json(CreateCommentaryJobResponse.parse({
      job: await serializeJob(existing.job, existing.upload),
      checkoutUrl: null,
    }));
    return;
  }

  try {
    const voices = await getVoices();
    const voice = voices.find((item) => item.voiceId === body.voiceId);
    if (!voice) {
      response.status(400).json({
        message: "That commentator voice isn't available right now. Please pick another voice.",
      });
      return;
    }
    if (!voice.languages.includes(body.language)) {
      response.status(400).json({ message: "Choose a voice available in the selected commentary language." });
      return;
    }

    // Lock the upload and take its CURRENT owner: if this browser's guest
    // clips were claimed into an account while the request was in flight, the
    // new clip belongs to that account too (claiming locks the same rows), so
    // a clip can never be left behind on an emptied guest identity.
    const job = await db.transaction(async (tx) => {
      const [locked] = await tx.select({ ownerId: commentaryUploadsTable.ownerId })
        .from(commentaryUploadsTable).where(eq(commentaryUploadsTable.id, upload.id)).for("update");
      if (!locked) return undefined;
      const [inserted] = await tx
      .insert(commentaryJobsTable)
      .values({
        ownerId: locked.ownerId,
        uploadId: upload.id,
        personality: body.personality,
        language: body.language,
        voiceId: voice.voiceId,
        voiceName: voice.name,
        // Guests sign up before anything starts (their first clip is free);
        // accounts go straight to their free clip or the £2.49 checkout.
        status: request.ownerKind === "guest" ? "awaiting_signup" : "awaiting_payment",
        stage: request.ownerKind === "guest" ? "signup" : "payment",
        progress: 0,
        events: [],
        segments: [],
        ...focus,
      })
      .returning();
      return inserted;
    });
    if (!job) throw new Error("COMMENTARY_JOB_INSERT_FAILED");
    response.status(201).json(
      CreateCommentaryJobResponse.parse(
        await startOrCheckout(job, upload, request),
      ),
    );
  } catch (error) {
    if (getDbErrorCode(error) === "23505") {
      const [job] = await db
        .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
        .from(commentaryJobsTable)
        .innerJoin(
          commentaryUploadsTable,
          eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
        )
        .where(
          and(
            eq(commentaryJobsTable.uploadId, upload.id),
            // The request was authorised for this upload above; its clip may
            // since have been claimed into the signed-in account.
            eq(commentaryJobsTable.ownerId, commentaryUploadsTable.ownerId),
            sql`${commentaryJobsTable.parentJobId} IS NULL`,
          ),
        )
        .limit(1);
      if (job) {
        if (job.job.status === "awaiting_payment" || job.job.status === "awaiting_signup") {
          try {
            response.json(CreateCommentaryJobResponse.parse(
              await startOrCheckout(job.job, job.upload, request),
            ));
          } catch (checkoutError) {
            request.log.error(
              { errorName: getErrorName(checkoutError) },
              "Could not create Stripe Checkout for commentary job",
            );
            response.status(checkoutErrorStatus(checkoutError)).json({ message: checkoutErrorMessage(checkoutError) });
          }
        } else {
          response.json(CreateCommentaryJobResponse.parse({
            job: await serializeJob(job.job, job.upload),
            checkoutUrl: null,
          }));
        }
        return;
      }
    }
    request.log.error(
      { errorName: getErrorName(error) },
      "Could not prepare commentary checkout",
    );
    response.status(checkoutErrorStatus(error)).json({
      message: checkoutErrorMessage(error),
    });
  }
});

router.post(
  "/commentary-jobs/:jobId/checkout",
  resolveOwner("required"),
  async (request, response) => {
    const params = GetCommentaryJobParams.safeParse(request.params);
    if (!params.success || !isUuid(params.data.jobId)) {
      response.status(404).json({ message: "Clip not found." });
      return;
    }
    const owned = await getOwnedJob(params.data.jobId, authenticatedOwner(request));
    if (!owned) {
      response.status(404).json({ message: "The original clip has expired or was not found." });
      return;
    }
    if (owned.job.status !== "awaiting_payment") {
      response.status(409).json({ message: "This clip is no longer waiting for payment." });
      return;
    }

    try {
      response.json(
        CreateCommentaryCheckoutResponse.parse(
          // Accounts get the same decision as "start": a free first clip if
          // still eligible (e.g. after a temporary Clerk outage), else checkout.
          await startOrCheckout(owned.job, owned.upload, request),
        ),
      );
    } catch (error) {
      request.log.error(
        { errorName: getErrorName(error) },
        "Could not create Stripe Checkout for commentary job",
      );
      response.status(checkoutErrorStatus(error)).json({ message: checkoutErrorMessage(error) });
    }
  },
);

router.get(
  "/commentary-jobs/:jobId/video",
  resolveOwner("required"),
  async (request, response) => {
    const params = GetCommentaryJobParams.parse(request.params);
    if (!isUuid(params.jobId)) {
      response.status(404).json({ message: "Video not found." });
      return;
    }
    const [job] = await db
      .select({
        resultPath: commentaryJobsTable.resultPath,
        resultObjectPath: commentaryJobsTable.resultObjectPath,
        uploadedAt: commentaryUploadsTable.createdAt,
        status: commentaryJobsTable.status,
        displayName: commentaryJobsTable.displayName,
        fileName: commentaryUploadsTable.fileName,
      })
      .from(commentaryJobsTable)
      .innerJoin(
        commentaryUploadsTable,
        eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
      )
      .where(
        and(
          eq(commentaryJobsTable.id, params.jobId),
          eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
        ),
      )
      .limit(1);
    if (
      !job ||
      job.status !== "completed" ||
      mediaExpired(job.uploadedAt) ||
      (!job.resultPath && !job.resultObjectPath)
    ) {
      response.status(404).json({ message: "The finished video is not available." });
      return;
    }
    if (!job.resultObjectPath && job.resultPath) {
      try {
        await stat(job.resultPath);
      } catch {
        response.status(404).json({ message: "The finished video has expired." });
        return;
      }
    }
    response.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (request.query.download === "1") {
      response.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeDownloadName(job.displayName || path.basename(job.fileName, path.extname(job.fileName)))}-commentary.mp4"`,
      );
    } else {
      response.setHeader("Content-Disposition", "inline");
    }
    if (job.resultObjectPath) {
      await sendPrivateObject(request, response, job.resultObjectPath);
    } else if (job.resultPath) {
      response.type("video/mp4");
      sendPrivateMedia(request, response, job.resultPath);
    }
  },
);

router.get("/commentary-jobs/:jobId", resolveOwner("required"), async (request, response) => {
  const params = GetCommentaryJobParams.parse(request.params);
  if (!isUuid(params.jobId)) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  const [row] = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(
      and(
        eq(commentaryJobsTable.id, params.jobId),
        eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
      ),
    )
    .limit(1);
  if (!row || mediaExpired(row.upload.createdAt)) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  response.json(
    GetCommentaryJobResponse.parse(
      await serializeJob(row.job, row.upload),
    ),
  );
});

router.post(
  "/commentary-jobs/:jobId/retry",
  resolveOwner("required"),
  async (request, response) => {
    const params = RetryCommentaryJobParams.parse(request.params);
    if (!isUuid(params.jobId)) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    const owned = await getOwnedJob(params.jobId, authenticatedOwner(request));
    if (!owned) {
      response.status(404).json({ message: "The original clip has expired or was not found." });
      return;
    }
    const [job] = await db
      .select()
      .from(commentaryJobsTable)
      .where(
        and(
          eq(commentaryJobsTable.id, params.jobId),
          eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
        ),
      )
      .limit(1);
    if (!job) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    if (job.status !== "failed") {
      response.status(409).json({ message: "Only failed jobs can be retried." });
      return;
    }
    if (!job.paidAt) {
      response.status(409).json({
        message: "Payment is required before this clip can be generated.",
      });
      return;
    }
    if (job.processingAttempts >= 6) { // MAX_PROCESSING_ATTEMPTS in commentaryPipeline.ts
      response.status(409).json({
        message: "This clip has reached its retry limit. Please get in touch and we'll sort it out.",
      });
      return;
    }

    // Conditional on the state we just validated: concurrent taps or a
    // late-writing worker cannot double-queue or revive a non-failed job.
    const [requeued] = await db
      .update(commentaryJobsTable)
      .set({
        status: "queued",
        errorMessage: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(commentaryJobsTable.id, job.id),
        eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
        eq(commentaryJobsTable.status, "failed"),
        sql`${commentaryJobsTable.paidAt} IS NOT NULL`,
        lt(commentaryJobsTable.processingAttempts, 6),
      ))
      .returning({ id: commentaryJobsTable.id });
    if (!requeued) {
      response.status(409).json({ message: "This clip is already being retried or can no longer be retried." });
      return;
    }
    const row = await getOwnedJob(job.id, authenticatedOwner(request));
    if (!row) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    response.json(
      RetryCommentaryJobResponse.parse(
        await serializeJob(row.job, row.upload),
      ),
    );
  },
);

router.patch("/commentary-jobs/:jobId/name", resolveOwner("required"), async (request, response) => {
  const params = RenameCommentaryJobParams.parse(request.params);
  const parsed = RenameCommentaryJobBody.safeParse(request.body);
  const displayName = parsed.success ? parsed.data.displayName.trim() : "";
  if (!displayName || /[\u0000-\u001f\u007f]/.test(displayName)) {
    response.status(400).json({ message: "Enter a clip name between 1 and 80 characters." });
    return;
  }
  if (!isUuid(params.jobId)) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  const owned = await getOwnedJob(params.jobId, authenticatedOwner(request));
  if (!owned) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  const [updated] = await db.update(commentaryJobsTable)
    .set({ displayName, updatedAt: new Date() })
    .where(and(
      eq(commentaryJobsTable.id, params.jobId),
      eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
    ))
    .returning();
  if (!updated) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  response.json(GetCommentaryJobResponse.parse(await serializeJob(updated, owned.upload)));
});

router.delete(
  "/commentary-jobs/:jobId",
  resolveOwner("required"),
  async (request, response) => {
    const params = DeleteCommentaryJobParams.parse(request.params);
    if (!isUuid(params.jobId)) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    const row = await getOwnedJob(params.jobId, authenticatedOwner(request));
    if (!row) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    if (row.job.status === "processing") {
      response.status(409).json({
        message: "Wait for processing to finish before deleting this job.",
      });
      return;
    }

    try {
      const result = await deleteOwnedJobMedia(
        row.job.id, authenticatedOwner(request), getMatchdayDataRoot(),
      );
      if (result === "processing") {
        response.status(409).json({ message: "Wait for processing to finish before deleting this job." });
        return;
      }
      if (result === "payment_confirming") {
        response.status(409).json({ message: "Payment is being confirmed. Refresh before deleting this clip." });
        return;
      }
      response.status(result === "missing" ? 404 : 204).end();
    } catch (error) {
      request.log.error({ errorName: getErrorName(error) }, "Private clip deletion failed");
      response.status(503).json({ message: "The clip could not be fully deleted. Please try again." });
    }
  },
);

async function discardUploadIntent(id: string, objectPath: string): Promise<void> {
  // Keep the record until its signed PUT URL has expired: a client may still
  // recreate the staged object, so cleanup must retain the path for that window.
  await deletePrivateObject(objectPath);
  await db.update(commentaryUploadIntentsTable)
    .set({ status: "rejected" })
    .where(eq(commentaryUploadIntentsTable.id, id));
}

async function getVoices() {
  if (voiceCache && voiceCache.expiresAt > Date.now()) return voiceCache.voices;
  const voices = await listAvailableVoices();
  voiceCache = { voices, expiresAt: Date.now() + 45_000 };
  return voices;
}

async function getOwnedJob(jobId: string, ownerId: string) {
  const [row] = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(
      and(
        eq(commentaryJobsTable.id, jobId),
        eq(commentaryJobsTable.ownerId, ownerId),
      ),
    )
    .limit(1);
  return row && !mediaExpired(row.upload.createdAt) ? row : null;
}

async function serializeJob(
  job: typeof commentaryJobsTable.$inferSelect,
  upload: typeof commentaryUploadsTable.$inferSelect,
) {
  let resultVideoUrl: string | null = null;
  if (job.status === "completed" && !mediaExpired(upload.createdAt)) {
    if (job.resultObjectPath) {
      resultVideoUrl = `/api/commentary-jobs/${job.id}/video`;
    } else if (job.resultPath) {
      try {
        const file = await stat(job.resultPath);
        if (file.isFile() && file.size > 0) {
          resultVideoUrl = `/api/commentary-jobs/${job.id}/video`;
        }
      } catch {
        resultVideoUrl = null;
      }
    }
  }

  return {
    id: job.id,
    fileName: upload.fileName,
    displayName: job.displayName || path.basename(upload.fileName, path.extname(upload.fileName)).slice(0, 80) || "My football clip",
    personality: job.personality,
    language: job.language,
    voiceId: job.voiceId,
    voiceName: voiceCatalogue[job.voiceId]?.name ?? job.voiceName,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    durationSeconds: upload.durationSeconds,
    width: upload.width,
    height: upload.height,
    frameRate: upload.frameRate,
    playerName: job.playerName,
    teamName: job.teamName,
    focusMode: job.focusMode === "team" || !job.playerName ? "team" : "player",
    playerRole: job.playerRole,
    playerCue: job.playerCue,
    focusNote: job.focusNote,
    events: job.events,
    segments: job.segments,
    errorMessage: job.errorMessage,
    resultVideoUrl,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/**
 * What happens when a clip is created or its page asks to start it:
 * - a guest's new clip waits for sign-up (nothing runs, nothing is charged);
 *   a guest clip already awaiting payment (from before) keeps its checkout;
 * - a signed-in account uses its free first clip if eligible (verified email,
 *   new account, unused, within the daily cap): the clip starts immediately;
 * - otherwise the normal £2.49 checkout, processing only after payment.
 * Idempotent: a clip already started is returned as it is.
 */
async function startOrCheckout(
  job: typeof commentaryJobsTable.$inferSelect,
  upload: typeof commentaryUploadsTable.$inferSelect,
  request: Request,
) {
  if (job.status !== "awaiting_signup" && job.status !== "awaiting_payment") {
    return { job: await serializeJob(job, upload), checkoutUrl: null };
  }
  if (request.ownerKind !== "account") {
    if (job.status === "awaiting_payment") return createCheckoutResult(job, upload, request);
    return { job: await serializeJob(job, upload), checkoutUrl: null };
  }
  // Only ask Clerk when the offer is on. If Clerk can't be reached, fail with
  // a retryable error: never turn a temporary outage into "please pay".
  if (freeClipLaunchAt() && !job.stripeCheckoutSessionId) {
    const facts = await clerkAccountFacts(request).catch((error: unknown) => {
      request.log.warn({ errorName: getErrorName(error) }, "Could not read the account from Clerk");
      throw new Error("ACCOUNT_CHECK_UNAVAILABLE");
    });
    const emailKey = facts.verifiedEmail ? normaliseEmailKey(facts.verifiedEmail) : null;
    if (emailKey) {
      const decision = await reserveFreeClip({
        account: request.dbUser!, accountCreatedAt: facts.createdAt, emailKey, jobId: job.id,
      });
      request.log.info({ jobId: job.id, decision }, "Free first clip decision");
      if (decision.kind === "reserved" || decision.kind === "already_free") {
        const [started] = await db.select().from(commentaryJobsTable).where(eq(commentaryJobsTable.id, job.id)).limit(1);
        return { job: await serializeJob(started ?? job, upload), checkoutUrl: null };
      }
    }
  }
  let payable = job;
  if (job.status === "awaiting_signup") {
    const [updated] = await db.update(commentaryJobsTable)
      .set({ status: "awaiting_payment", stage: "payment", updatedAt: new Date() })
      .where(and(eq(commentaryJobsTable.id, job.id), eq(commentaryJobsTable.status, "awaiting_signup")))
      .returning();
    if (updated) payable = updated;
    else {
      const [current] = await db.select().from(commentaryJobsTable).where(eq(commentaryJobsTable.id, job.id)).limit(1);
      if (!current) throw new Error("COMMENTARY_JOB_NO_LONGER_EXISTS");
      payable = current;
      if (current.status !== "awaiting_payment") return { job: await serializeJob(current, upload), checkoutUrl: null };
    }
  }
  return createCheckoutResult(payable, upload, request);
}

/** Start a clip once signed in: the free first clip, or the £2.49 checkout. */
router.post("/commentary-jobs/:jobId/start", resolveOwner("required"), async (request, response) => {
  const jobId = String(request.params.jobId ?? "");
  if (!isUuid(jobId)) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  if (request.ownerKind !== "account") {
    response.status(401).json({ message: "Create your free account to start this clip." });
    return;
  }
  const [row] = await db.select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(commentaryUploadsTable, eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id))
    .where(and(eq(commentaryJobsTable.id, jobId), eq(commentaryJobsTable.ownerId, authenticatedOwner(request))))
    .limit(1);
  if (!row) {
    response.status(404).json({ message: "Job not found." });
    return;
  }
  try {
    response.json(CreateCommentaryJobResponse.parse(await startOrCheckout(row.job, row.upload, request)));
  } catch (error) {
    request.log.error({ errorName: getErrorName(error) }, "Could not start commentary job");
    response.status(checkoutErrorStatus(error)).json({ message: checkoutErrorMessage(error) });
  }
});

/** Is this visitor's first clip free? (Button label only; the server decides at start.) */
router.get("/free-clip", resolveOwner("optional"), async (request, response) => {
  try {
    if (request.ownerKind !== "account" || !request.dbUser) {
      // Signed out: promise a free first clip only while the offer is actually open.
      response.json({ signedIn: false, freeClipAvailable: await freeClipOfferOpen() });
      return;
    }
    if (!freeClipLaunchAt()) {
      response.json({ signedIn: true, freeClipAvailable: false });
      return;
    }
    const facts = await clerkAccountFacts(request);
    const emailKey = facts.verifiedEmail ? normaliseEmailKey(facts.verifiedEmail) : null;
    response.json({ signedIn: true, freeClipAvailable: await freeClipAvailable(request.dbUser, facts.createdAt, emailKey) });
  } catch (error) {
    // Unknown: show neutral wording; the server still decides at start.
    request.log.warn({ errorName: getErrorName(error) }, "Could not check free clip availability");
    response.json({ signedIn: request.ownerKind === "account", freeClipAvailable: null });
  }
});

async function createCheckoutResult(
  job: typeof commentaryJobsTable.$inferSelect,
  upload: typeof commentaryUploadsTable.$inferSelect,
  request: Request,
) {
  // Checkout lasts up to 24 hours; never take payment against expiring media.
  if (upload.createdAt.getTime() < Date.now() - 6 * 24 * 60 * 60 * 1000) {
    throw new Error("CHECKOUT_UPLOAD_TOO_OLD");
  }
  const origin = trustedCheckoutOrigin(request);
  return db.transaction(async (tx) => {
    // Match media deletion's lock order to protect an upload while attaching
    // its payable session. Concurrent checkout requests reuse the saved session.
    const [lockedUpload] = await tx.select().from(commentaryUploadsTable)
      .where(eq(commentaryUploadsTable.id, upload.id)).for("update");
    const [currentJob] = await tx.select().from(commentaryJobsTable)
      .where(and(eq(commentaryJobsTable.id, job.id), eq(commentaryJobsTable.ownerId, job.ownerId)))
      .for("update");
    if (!lockedUpload || !currentJob) throw new Error("COMMENTARY_JOB_NO_LONGER_EXISTS");
    if (currentJob.status !== "awaiting_payment") {
      return { job: await serializeJob(currentJob, lockedUpload), checkoutUrl: null };
    }
    const checkout = await createOrReuseCommentaryCheckout(currentJob, origin);
    const [updated] = await tx
      .update(commentaryJobsTable)
      .set({
        stripeCheckoutSessionId: checkout.session.id,
        stripeCheckoutLivemode: checkout.session.livemode,
        updatedAt: new Date(),
      })
      .where(and(
        eq(commentaryJobsTable.id, currentJob.id),
        eq(commentaryJobsTable.ownerId, currentJob.ownerId),
        eq(commentaryJobsTable.status, "awaiting_payment"),
      ))
      .returning();
    if (!updated) throw new Error("COMMENTARY_JOB_NO_LONGER_EXISTS");
    return {
      job: await serializeJob(updated, lockedUpload),
      checkoutUrl: checkout.checkoutUrl,
    };
  });
}

function trustedCheckoutOrigin(request: Request): string {
  const header = request.get("origin");
  if (!header) throw new Error("CHECKOUT_ORIGIN_MISSING");
  let origin: URL;
  try {
    origin = new URL(header);
  } catch {
    throw new Error("CHECKOUT_ORIGIN_INVALID");
  }
  if (origin.protocol !== "https:") {
    throw new Error("CHECKOUT_ORIGIN_UNTRUSTED");
  }

  const allowedHosts = [
    process.env.REPLIT_DEV_DOMAIN,
    ...(process.env.REPLIT_DOMAINS ?? "").split(","),
  ]
    .map((value) => value?.trim().replace(/^https?:\/\//, "").toLowerCase())
    .filter((value): value is string => Boolean(value));
  if (!allowedHosts.includes(origin.host.toLowerCase())) {
    throw new Error("CHECKOUT_ORIGIN_UNTRUSTED");
  }
  return origin.origin;
}


function checkoutErrorStatus(error: unknown): number {
  if (error instanceof Error && (
    error.message === "ACCOUNT_CHECK_UNAVAILABLE" ||
    error.message === "SOURCE_CLIP_UNAVAILABLE" ||
    error.message === "UPLOAD_NOT_FOUND"
  )) return 503;
  return 502;
}

function checkoutErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message === "ACCOUNT_CHECK_UNAVAILABLE") {
    return "We couldn’t confirm your account just now. Your clip is saved; please try again in a moment.";
  }
  if (error instanceof Error && error.message === "CHECKOUT_UPLOAD_TOO_OLD") {
    return "This saved upload is nearing expiry. Please upload your clip again before paying.";
  }
  if (error instanceof Error && error.message === "STRIPE_COMMENTARY_PRICE_UNAVAILABLE") {
    return "Secure checkout is not ready yet. Please try again shortly.";
  }
  return "We couldn’t open secure checkout. Your clip is saved; please try again.";
}

// Media lives under the hidden `.data/` folder. Express's sendFile ignores
// dot-directories by default and answers 404, so allow them explicitly; the
// path is always server-derived, never taken from the request.
function sendPrivateMedia(
  request: Request,
  response: Response,
  mediaPath: string,
): void {
  response.sendFile(path.resolve(mediaPath), { dotfiles: "allow" }, (error) => {
    if (!error) return;
    request.log.error({ errorName: getErrorName(error) }, "Could not stream private media");
    if (!response.headersSent) response.status(404).end();
  });
}

function safeDownloadName(fileName: string): string {
  return (
    fileName
      .normalize("NFKD")
      .replace(/[^a-z0-9_-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "star-player"
  );
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function authenticatedOwner(request: Request): string {
  if (!request.dbUser) throw new Error("AUTH_REQUIRED");
  return request.dbUser.id;
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function getDbErrorCode(error: unknown): string | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return null;
}

/** Explicitly attach this browser's guest clips to the signed-in account
 * (also happens automatically on the first signed-in request; see resolveOwner). */
router.post("/guest/claim", requireAuth, async (request, response) => {
  const token = readGuestToken(request);
  if (!token) {
    response.json({ claimedJobs: 0 });
    return;
  }
  try {
    const claimedJobs = await claimGuestClips(guestUserId(token), authenticatedOwner(request));
    clearGuestCookie(request, response);
    response.json({ claimedJobs });
  } catch (error) {
    request.log.error({ errorName: getErrorName(error) }, "Could not attach guest clips to account");
    response.status(500).json({ message: "We couldn't move your clip into your account. It's still safe here; please try again." });
  }
});

export default router;
