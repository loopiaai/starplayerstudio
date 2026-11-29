export type UploadValidationStage = "metadata" | "download" | "probe" | "seal" | "save";

/** Do not expose private paths, signed URLs, filenames or raw subprocess output. */
export function describeUploadFailure(error: unknown, stage: UploadValidationStage) {
  const detail = error && typeof error === "object"
    ? error as { name?: unknown; message?: unknown; code?: unknown; killed?: unknown; signal?: unknown }
    : {};
  const errorCode = typeof detail.code === "number" ||
    (typeof detail.code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(detail.code))
    ? detail.code : undefined;
  const errorReason = typeof detail.message === "string" &&
    /^(?:PRIVATE_[A-Z0-9_]+|COMMENTARY_UPLOAD_INSERT_FAILED)$/.test(detail.message)
    ? detail.message : undefined;
  // A failed ffprobe invocation is not necessarily an invalid customer video:
  // missing executables, permissions, timeouts and storage failures are ours.
  const invalidVideo = stage === "probe" && !detail.killed && !detail.signal && (
    (typeof errorCode === "number" && errorCode > 0) ||
    errorCode === "INVALID_VIDEO_METADATA"
  );
  return {
    status: invalidVideo ? 422 : 503,
    message: invalidVideo
      ? "This file could not be read as a playable video. Choose an MP4 or MOV clip. You haven’t been charged."
      : "Our video service couldn’t check your upload. You haven’t been charged. Please try again shortly.",
    log: {
      validationStage: stage,
      errorName: typeof detail.name === "string" ? detail.name : "UnknownError",
      errorCode,
      errorReason,
      timedOut: detail.killed === true,
    },
  };
}
