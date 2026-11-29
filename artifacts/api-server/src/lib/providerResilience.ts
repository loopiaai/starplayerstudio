/**
 * Shared deadline + retry policy for every paid-pipeline provider call
 * (Gemini, Claude, ElevenLabs, Shotstack).
 *
 * Rules:
 * - Every attempt has a hard deadline, so one hung request cannot stall the
 *   single job worker.
 * - Transient failures (timeouts, dropped connections, 408/409/425/429/5xx,
 *   overload, malformed or schema-invalid model output) are retried with
 *   jittered exponential back-off.
 * - Permanent failures (bad credentials, permission, missing voice, invalid
 *   request) fail fast so the customer sees a precise message.
 */

export class ProviderTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`PROVIDER_TIMEOUT:${label}:${timeoutMs}`);
    this.name = "ProviderTimeoutError";
  }
}

const PERMANENT_CODES = [
  "ELEVENLABS_VOICES_PERMISSION_MISSING",
  "ELEVENLABS_VOICE_NOT_AVAILABLE",
  "VIDEO_FRAME_CHUNK_TOO_LARGE",
  "SIGNED_MEDIA_DELIVERY_NOT_CONFIGURED",
  "SERVER_AUDIO_ASSETS_MISSING",
  "JOB_DELETED",
  "JOB_SUPERSEDED",
];

function statusFromMessage(message: string): number | null {
  const match = /(?:HTTP_|status(?:\s*code)?[:\s]+|got status:?\s*|^)(\d{3})\b/i.exec(message);
  if (!match) return null;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : null;
}

export function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object") {
    const candidate = (error as { status?: unknown; statusCode?: unknown; code?: unknown });
    for (const value of [candidate.status, candidate.statusCode, candidate.code]) {
      if (typeof value === "number" && value >= 100 && value <= 599) return value;
    }
  }
  return error instanceof Error ? statusFromMessage(error.message) : null;
}

/** True when another attempt has a realistic chance of succeeding. */
export function isTransientProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (error instanceof ProviderTimeoutError) return true;
  if (PERMANENT_CODES.some((code) => error.message === code)) return false;

  const status = errorStatus(error);
  if (status !== null) {
    if (status === 408 || status === 409 || status === 425 || status === 429) return true;
    if (status >= 500) return true;
    if (status >= 400) return false;
  }

  const text = `${error.name} ${error.message}`.toLowerCase();
  if (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    error.name === "SyntaxError" || // malformed model JSON
    error.name === "ZodError" || // model JSON that broke the schema
    text.includes("model_returned_invalid_json") ||
    text.includes("empty_audio") ||
    text.includes("fetch failed") ||
    text.includes("network") ||
    text.includes("socket") ||
    text.includes("econnreset") ||
    text.includes("econnrefused") ||
    text.includes("etimedout") ||
    text.includes("eai_again") ||
    text.includes("epipe") ||
    text.includes("timeout") ||
    text.includes("timed out") ||
    text.includes("overloaded") ||
    text.includes("unavailable") ||
    text.includes("rate limit") ||
    text.includes("ratelimit") ||
    text.includes("quota") ||
    text.includes("resource_exhausted") ||
    text.includes("internal error") ||
    text.includes("connection")
  ) {
    return true;
  }
  return false;
}

export type ResilientOptions = {
  /** Total attempts including the first. */
  attempts: number;
  /** Deadline for each individual attempt. */
  timeoutMs: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  isRetryable?: (error: unknown) => boolean;
  onRetry?: (info: { attempt: number; error: unknown; delayMs: number }) => void;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Cancels the current attempt and all further retries (e.g. job deadline). */
  parentSignal?: AbortSignal;
};

function parentAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("OPERATION_CANCELLED");
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withDeadline<T>(
  label: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) throw parentAbortError(parentSignal);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onParentAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    if (!parentSignal) return;
    onParentAbort = () => {
      const error = parentAbortError(parentSignal);
      controller.abort(error);
      reject(error);
    };
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  });
  cancelled.catch(() => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderTimeoutError(label, timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    // Race as well as abort: some SDKs ignore the signal.
    return await Promise.race([run(controller.signal), timeout, cancelled]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onParentAbort) parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export async function resilientCall<T>(
  label: string,
  run: (signal: AbortSignal, attempt: number) => Promise<T>,
  options: ResilientOptions,
): Promise<T> {
  const {
    attempts,
    timeoutMs,
    baseDelayMs = 1_000,
    maxDelayMs = 12_000,
    isRetryable = isTransientProviderError,
    onRetry,
    sleep = defaultSleep,
    parentSignal,
  } = options;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await withDeadline(label, timeoutMs, (signal) => run(signal, attempt), parentSignal);
    } catch (error) {
      lastError = error;
      if (parentSignal?.aborted) throw parentAbortError(parentSignal);
      if (attempt >= attempts || !isRetryable(error)) throw error;
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) +
        Math.floor(Math.random() * 400);
      onRetry?.({ attempt, error, delayMs });
      await withDeadline(label, delayMs + 60_000, () => sleep(delayMs), parentSignal);
    }
  }
  throw lastError;
}
