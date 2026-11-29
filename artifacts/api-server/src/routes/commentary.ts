import {
  CompleteCommentaryUploadParams,
  CompleteCommentaryUploadResponse,
  CreateCommentaryJobBody,
  CreateCommentaryJobResponse,
  DeleteCommentaryJobParams,
  GetCommentaryJobParams,
  GetCommentaryJobResponse,
  GetCommentarySummaryResponse,
  ListCommentaryJobsQueryParams,
  ListCommentaryJobsResponse,
  ListCommentaryVoicesResponse,
  RegenerateCommentaryJobBody,
  RegenerateCommentaryJobParams,
  RegenerateCommentaryJobResponse,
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
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { Router, type NextFunction, type Request, type Response } from "express";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  listAvailableVoices,
} from "../lib/commentaryAi";
import { normalizeStoryFocus } from "../lib/commentaryFocus";
import { getMatchdayDataRoot } from "../lib/commentaryPipeline";
import { probeVideo } from "../lib/mediaTools";
import { verifySignedSource } from "../lib/shotstack";
import {
  createPrivateUploadUrl,
  deletePrivateObject,
  downloadPrivateObject,
  getPrivateObjectFile,
  privateObjectExists,
  setPrivateObjectOwner,
} from "../lib/commentaryStorage";
import { voiceCatalogue } from "../lib/voiceCatalogue";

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

router.get(
  "/commentary-jobs/uploads/:uploadId/source",
  async (request, response) => {
    const uploadId = request.params.uploadId;
    const jobId = readQueryString(request.query.job);
    const kind = readQueryString(request.query.kind);
    const expiresAt = readQueryString(request.query.expires);
    const signature = readQueryString(request.query.signature);
    if (
      !isUuid(uploadId) ||
      !isUuid(jobId) ||
      (kind !== "source" && kind !== "mixed") ||
      !expiresAt ||
      !signature ||
      !verifySignedSource({ uploadId, jobId, kind, expiresAt, signature })
    ) {
      response.status(404).end();
      return;
    }

    const [rows] = await db
      .select({
        sourcePath: commentaryUploadsTable.sourcePath,
        sourceObjectPath: commentaryUploadsTable.sourceObjectPath,
      })
      .from(commentaryJobsTable)
      .innerJoin(
        commentaryUploadsTable,
        eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
      )
      .where(
        and(
          eq(commentaryJobsTable.id, jobId),
          eq(commentaryJobsTable.uploadId, uploadId),
        ),
      )
      .limit(1);
    if (!rows) {
      response.status(404).end();
      return;
    }

    if (kind === "source" && rows.sourceObjectPath) {
      response.setHeader("Cache-Control", "private, no-store, max-age=0");
      await sendPrivateObject(request, response, rows.sourceObjectPath);
      return;
    }

    const mediaPath =
      kind === "mixed"
        ? path.join(getMatchdayDataRoot(), "work", jobId, "mixed.mp4")
        : rows.sourcePath;
    if (!mediaPath) {
      response.status(404).end();
      return;
    }
    try {
      const file = await stat(mediaPath);
      if (!file.isFile() || file.size === 0) {
        response.status(404).end();
        return;
      }
    } catch {
      response.status(404).end();
      return;
    }

    response.setHeader("Cache-Control", "private, no-store, max-age=0");
    response.setHeader("Content-Type", "video/mp4");
    sendPrivateMedia(request, response, mediaPath);
  },
);

router.post(
  "/commentary-jobs/uploads/request",
  requireAuth,
  async (request, response) => {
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
  requireAuth,
  async (request, response) => {
    const params = CompleteCommentaryUploadParams.safeParse(request.params);
    if (!params.success) {
      response.status(404).json({ message: "Upload session not found." });
      return;
    }

    const [intent] = await db
      .select()
      .from(commentaryUploadIntentsTable)
      .where(
        and(
          eq(commentaryUploadIntentsTable.id, params.data.uploadId),
          eq(commentaryUploadIntentsTable.ownerId, authenticatedOwner(request)),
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
      `${intent.id}${path.extname(intent.fileName).toLowerCase()}`,
    );
    try {
      const storedFile = await getPrivateObjectFile(intent.objectPath);
      const [metadata] = await storedFile.getMetadata();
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
      await downloadPrivateObject(intent.objectPath, temporaryPath);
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

      await setPrivateObjectOwner(intent.objectPath, intent.ownerId);
      const [upload] = await db
        .insert(commentaryUploadsTable)
        .values({
          ownerId: intent.ownerId,
          fileName: intent.fileName,
          mimeType: intent.mimeType,
          sizeBytes: actualSize,
          sourcePath: null,
          sourceObjectPath: intent.objectPath,
          durationSeconds: media.durationSeconds,
          width: media.width,
          height: media.height,
          frameRate: media.frameRate,
        })
        .returning();
      if (!upload) throw new Error("COMMENTARY_UPLOAD_INSERT_FAILED");
      await db
        .delete(commentaryUploadIntentsTable)
        .where(eq(commentaryUploadIntentsTable.id, intent.id))
        .catch((error: unknown) => {
          request.log.warn(
            { errorName: getErrorName(error) },
            "Could not remove a completed upload intent",
          );
        });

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
      request.log.error(
        { errorName: getErrorName(error) },
        "Could not validate private commentary upload",
      );
      response.status(422).json({
        message: "The uploaded file could not be validated as a playable video. Try again.",
      });
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  },
);

router.get("/commentary-voices", requireAuth, async (request, response) => {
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

router.get("/commentary-jobs/summary", requireAuth, async (request, response) => {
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

router.get("/commentary-jobs", requireAuth, async (request, response) => {
  const query = ListCommentaryJobsQueryParams.parse(request.query);
  const rows = await db
    .select({ job: commentaryJobsTable, upload: commentaryUploadsTable })
    .from(commentaryJobsTable)
    .innerJoin(
      commentaryUploadsTable,
      eq(commentaryJobsTable.uploadId, commentaryUploadsTable.id),
    )
    .where(eq(commentaryJobsTable.ownerId, authenticatedOwner(request)))
    .orderBy(desc(commentaryJobsTable.createdAt))
    .limit(query.limit);

  const jobs = await Promise.all(
    rows.map(({ job, upload }) => serializeJob(job, upload)),
  );
  response.json(ListCommentaryJobsResponse.parse({ jobs }));
});

router.post("/commentary-jobs", requireAuth, async (request, response) => {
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
  if (!upload) {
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
    response.json(
      CreateCommentaryJobResponse.parse(
        await serializeJob(existing.job, existing.upload),
      ),
    );
    return;
  }

  try {
    const voices = await getVoices();
    const voice = voices.find((item) => item.voiceId === body.voiceId);
    if (!voice) {
      response.status(400).json({
        message: "Choose a voice available in the connected ElevenLabs account.",
      });
      return;
    }
    if (!voice.languages.includes(body.language)) {
      response.status(400).json({ message: "Choose a voice available in the selected commentary language." });
      return;
    }

    const [job] = await db
      .insert(commentaryJobsTable)
      .values({
        ownerId: authenticatedOwner(request),
        uploadId: upload.id,
        personality: body.personality,
        language: body.language,
        voiceId: voice.voiceId,
        voiceName: voice.name,
        status: "queued",
        stage: "queued",
        progress: 0,
        events: [],
        segments: [],
        ...focus,
      })
      .returning();
    if (!job) throw new Error("COMMENTARY_JOB_INSERT_FAILED");
    response.status(201).json(
      CreateCommentaryJobResponse.parse(await serializeJob(job, upload)),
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
            eq(commentaryJobsTable.ownerId, authenticatedOwner(request)),
            sql`${commentaryJobsTable.parentJobId} IS NULL`,
          ),
        )
        .limit(1);
      if (job) {
        response.json(
          CreateCommentaryJobResponse.parse(
            await serializeJob(job.job, job.upload),
          ),
        );
        return;
      }
    }
    request.log.error(
      { errorName: getErrorName(error) },
      "Could not queue commentary job",
    );
    response.status(502).json({
      message: "Could not queue this commentary job. Check voice access and retry.",
    });
  }
});

router.get(
  "/commentary-jobs/:jobId/video",
  requireAuth,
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
      (!job.resultPath && !job.resultObjectPath)
    ) {
      response.status(404).json({ message: "The finished video is not available." });
      return;
    }
    if (job.resultObjectPath) {
      if (!(await privateObjectExists(job.resultObjectPath))) {
        response.status(404).json({ message: "The finished video has expired." });
        return;
      }
    } else if (job.resultPath) {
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

router.get("/commentary-jobs/:jobId", requireAuth, async (request, response) => {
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
  if (!row) {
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
  requireAuth,
  async (request, response) => {
    const params = RetryCommentaryJobParams.parse(request.params);
    if (!isUuid(params.jobId)) {
      response.status(404).json({ message: "Job not found." });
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
    if (job.processingAttempts >= 3) {
      response.status(409).json({
        message: "This job has reached its retry limit. Create a new variation instead.",
      });
      return;
    }

    await db
      .update(commentaryJobsTable)
      .set({
        status: "queued",
        errorMessage: null,
        updatedAt: new Date(),
      })
      .where(eq(commentaryJobsTable.id, job.id));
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

router.post(
  "/commentary-jobs/:jobId/regenerate",
  requireAuth,
  async (request, response) => {
    const params = RegenerateCommentaryJobParams.parse(request.params);
    let body: ReturnType<typeof RegenerateCommentaryJobBody.parse>;
    try {
      body = RegenerateCommentaryJobBody.parse(request.body);
    } catch {
      response.status(400).json({
        message: "Choose a story focus, enter the required names, then choose a valid personality and voice.",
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
    if (!isUuid(params.jobId)) {
      response.status(404).json({ message: "Job not found." });
      return;
    }

    const source = await getOwnedJob(params.jobId, authenticatedOwner(request));
    if (!source) {
      response.status(404).json({ message: "Job not found." });
      return;
    }
    if (source.job.status === "processing" || source.job.status === "queued") {
      response.status(409).json({
        message: "Wait for this job to finish before creating another variation.",
      });
      return;
    }

    const voices = await getVoices().catch(() => null);
    const voice = voices?.find((item) => item.voiceId === body.voiceId);
    if (!voice) {
      response.status(400).json({
        message: "Choose a voice available in the connected ElevenLabs account.",
      });
      return;
    }
    if (!voice.languages.includes(body.language)) {
      response.status(400).json({ message: "Choose a voice available in the selected commentary language." });
      return;
    }
    const [job] = await db
      .insert(commentaryJobsTable)
      .values({
        ownerId: authenticatedOwner(request),
        uploadId: source.upload.id,
        parentJobId: source.job.id,
        displayName: source.job.displayName,
        personality: body.personality,
        language: body.language,
        voiceId: voice.voiceId,
        voiceName: voice.name,
        status: "queued",
        stage: "analysis",
        progress: 0,
        // Re-analyse with the current continuity logic and this variation's subject.
        events: [],
        segments: [],
        ...focus,
      })
      .returning();
    if (!job) {
      response.status(500).json({ message: "Could not create a new variation." });
      return;
    }
    response.status(201).json(
      RegenerateCommentaryJobResponse.parse(
        await serializeJob(job, source.upload),
      ),
    );
  },
);

router.patch("/commentary-jobs/:jobId/name", requireAuth, async (request, response) => {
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
  requireAuth,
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

    await db.delete(commentaryJobsTable).where(eq(commentaryJobsTable.id, row.job.id));
    await rm(path.join(getMatchdayDataRoot(), "work", row.job.id), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
    if (row.job.resultPath) {
      await rm(row.job.resultPath, { force: true }).catch(() => undefined);
    }

    const [remaining] = await db
      .select({ id: commentaryJobsTable.id })
      .from(commentaryJobsTable)
      .where(eq(commentaryJobsTable.uploadId, row.upload.id))
      .limit(1);
    if (!remaining) {
      await rm(row.upload.sourcePath, { force: true }).catch(() => undefined);
      await db
        .delete(commentaryUploadsTable)
        .where(eq(commentaryUploadsTable.id, row.upload.id));
    }
    response.status(204).end();
  },
);

function requireAuth(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (!request.isAuthenticated()) {
    response.status(401).json({ message: "Sign in to access the private testing studio." });
    return;
  }
  next();
}

async function finishUpload(
  request: Request,
  response: Response,
  uploadError?: unknown,
): Promise<void> {
  if (uploadError) {
    const errorCode = uploadError instanceof Error ? uploadError.message : "";
    const isSizeError =
      uploadError instanceof multer.MulterError &&
      uploadError.code === "LIMIT_FILE_SIZE";
    const isUnsupported = errorCode === "UNSUPPORTED_VIDEO_FORMAT";
    response.status(isSizeError ? 413 : 400).json({
      message: isSizeError
        ? "The clip is larger than the 100 MB upload limit."
        : isUnsupported
          ? "Upload an MP4 or MOV video file."
          : "The clip could not be uploaded. Try again.",
    });
    return;
  }

  const file = request.file;
  if (!file || !request.isAuthenticated()) {
    response.status(400).json({ message: "Choose an MP4 or MOV clip to upload." });
    return;
  }

  try {
    const metadata = await probeVideo(file.path);
    if (metadata.durationSeconds < 10 || metadata.durationSeconds > 30) {
      await rm(file.path, { force: true });
      response.status(422).json({
        message: "The clip must be between 10 and 30 seconds long.",
      });
      return;
    }
    if (metadata.width > MAX_DIMENSION || metadata.height > MAX_DIMENSION) {
      await rm(file.path, { force: true });
      response.status(422).json({
        message: "The clip must be 4K or smaller.",
      });
      return;
    }

    const [upload] = await db
      .insert(commentaryUploadsTable)
      .values({
        ownerId: request.user.id,
        fileName: path.basename(file.originalname).slice(0, 180),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        sourcePath: file.path,
        durationSeconds: metadata.durationSeconds,
        width: metadata.width,
        height: metadata.height,
        frameRate: metadata.frameRate,
      })
      .returning();
    if (!upload) throw new Error("COMMENTARY_UPLOAD_INSERT_FAILED");

    response.status(201).json(
      UploadCommentaryVideoResponse.parse({
        uploadId: upload.id,
        fileName: upload.fileName,
        durationSeconds: upload.durationSeconds,
        width: upload.width,
        height: upload.height,
        frameRate: upload.frameRate,
      }),
    );
  } catch (error) {
    await rm(file.path, { force: true }).catch(() => undefined);
    request.log.error(
      { errorName: getErrorName(error) },
      "Could not validate private commentary upload",
    );
    response.status(422).json({
      message: "The uploaded file could not be validated as a playable video.",
    });
  }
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
  return row ?? null;
}

async function serializeJob(
  job: typeof commentaryJobsTable.$inferSelect,
  upload: typeof commentaryUploadsTable.$inferSelect,
) {
  let resultVideoUrl: string | null = null;
  if (job.status === "completed" && job.resultPath) {
    try {
      const file = await stat(job.resultPath);
      if (file.isFile() && file.size > 0) {
        resultVideoUrl = `/api/commentary-jobs/${job.id}/video`;
      }
    } catch {
      resultVideoUrl = null;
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

function readQueryString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function authenticatedOwner(request: Request): string {
  if (!request.isAuthenticated()) throw new Error("AUTH_REQUIRED");
  return request.user.id;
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

export default router;
