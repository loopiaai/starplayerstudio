import { ReplitConnectors } from "@replit/connectors-sdk";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { logger } from "./logger";
import { resilientCall, withDeadline } from "./providerResilience";

const connectors = new ReplitConnectors();

type ShotstackEnvelope<T> = {
  success?: boolean;
  message?: string;
  response?: T;
};

type RenderResponse = {
  id?: string;
  status?: string;
  url?: string;
  error?: string;
};

export function createSignedSourceUrl(
  uploadId: string,
  jobId: string,
  kind: "source" | "mixed" = "source",
): string {
  const secret = process.env.SESSION_SECRET;
  const domain =
    process.env.REPLIT_DEV_DOMAIN ||
    process.env.REPLIT_DOMAINS?.split(",").map((value) => value.trim())[0];
  if (!secret || !domain) {
    throw new Error("SIGNED_MEDIA_DELIVERY_NOT_CONFIGURED");
  }

  const expiresAt = Date.now() + 30 * 60 * 1000;
  const payload = `${uploadId}.${jobId}.${kind}.${expiresAt}`;
  const signature = createHmac("sha256", secret)
    .update(payload)
    .digest("hex");
  return `https://${domain}/api/commentary-jobs/uploads/${uploadId}/source?job=${encodeURIComponent(jobId)}&kind=${kind}&expires=${expiresAt}&signature=${signature}`;
}

export function verifySignedSource({
  uploadId,
  jobId,
  kind,
  expiresAt,
  signature,
}: {
  uploadId: string;
  jobId: string;
  kind: "source" | "mixed";
  expiresAt: string;
  signature: string;
}): boolean {
  const secret = process.env.SESSION_SECRET;
  const expiration = Number(expiresAt);
  if (
    !secret ||
    !Number.isSafeInteger(expiration) ||
    expiration <= Date.now() ||
    expiration > Date.now() + 31 * 60 * 1000 ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

  const expected = createHmac("sha256", secret)
    .update(`${uploadId}.${jobId}.${kind}.${expiration}`)
    .digest();
  const supplied = Buffer.from(signature, "hex");
  return supplied.length === expected.length && timingSafeEqual(expected, supplied);
}

type IngestEnvelope = {
  data?: {
    id?: string;
    attributes?: {
      id?: string;
      url?: string;
      status?: string;
      source?: string;
      error?: string;
    };
  };
};

/**
 * Pushes a local file into Shotstack's ingest storage so the renderer never
 * has to reach back into this app. This works whether the app runs on a
 * private Preview URL, a private deployment, or a public one.
 */
export async function uploadSourceToShotstack(
  filePath: string,
  onPoll: () => Promise<void>,
): Promise<{ sourceId: string; sourceUrl: string }> {
  // Requesting an upload URL is side-effect free, so it is safe to retry.
  const uploadResponse = await requestShotstackWithRetry("/ingest/v1/upload", {
    method: "POST",
  });
  if (!uploadResponse.ok) {
    logger.error(
      { status: uploadResponse.status, shotstackError: uploadResponse.text.slice(0, 500) },
      "Shotstack refused the ingest upload request",
    );
    throw new Error(`SHOTSTACK_HTTP_${uploadResponse.status}`);
  }
  const upload = uploadResponse.json as IngestEnvelope;
  const sourceId = upload.data?.attributes?.id ?? upload.data?.id;
  const signedUrl = upload.data?.attributes?.url;
  if (!sourceId || !signedUrl) throw new Error("SHOTSTACK_INGEST_URL_MISSING");

  // Stream from disk with a known length: memory stays bounded however large
  // the video is (no whole-file buffering). A fresh stream per attempt.
  const { size } = await stat(filePath);
  let putStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const put = await fetch(signedUrl, {
      method: "PUT",
      headers: { "Content-Length": String(size) },
      body: Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>,
      duplex: "half",
      signal: AbortSignal.timeout(5 * 60 * 1000),
    } as RequestInit & { duplex: "half" });
    putStatus = put.status;
    await put.arrayBuffer().catch(() => undefined);
    if (put.ok) break;
    if (put.status < 500 && put.status !== 429) break;
    await new Promise((resolve) => setTimeout(resolve, 1_500 * 2 ** attempt));
  }
  if (putStatus < 200 || putStatus >= 300) {
    throw new Error(`SHOTSTACK_INGEST_UPLOAD_HTTP_${putStatus}`);
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < 5 * 60 * 1000) {
    const response = await requestShotstackWithRetry(
      `/ingest/v1/sources/${encodeURIComponent(sourceId)}`,
      { method: "GET" },
    );
    if (!response.ok) throw new Error(`SHOTSTACK_HTTP_${response.status}`);
    const source = response.json as IngestEnvelope;
    const status = source.data?.attributes?.status;
    const sourceUrl = source.data?.attributes?.source;
    if (status === "ready" && sourceUrl) return { sourceId, sourceUrl };
    if (status === "failed" || status === "deleted") {
      logger.error(
        { sourceId, status, shotstackError: source.data?.attributes?.error ?? null },
        "Shotstack could not ingest the mixed video",
      );
      throw new Error("SHOTSTACK_INGEST_FAILED");
    }
    await onPoll();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("SHOTSTACK_INGEST_TIMEOUT");
}

/** Best-effort removal of the ingested copy once rendering is finished. */
export async function deleteShotstackSource(sourceId: string): Promise<void> {
  try {
    const response = await requestShotstackWithRetry(
      `/ingest/v1/sources/${encodeURIComponent(sourceId)}`,
      { method: "DELETE" },
    );
    if (!response.ok && response.status !== 404) {
      logger.warn({ sourceId, status: response.status }, "Could not delete Shotstack source");
    }
  } catch (error) {
    logger.warn(
      { sourceId, errorName: error instanceof Error ? error.name : "UnknownError" },
      "Could not delete Shotstack source",
    );
  }
}

export async function renderWithShotstack({
  sourceUrl,
  durationSeconds,
  width,
  height,
  frameRate,
  playerName,
  teamName,
  existingRenderId,
  onRenderId,
  onPoll,
}: {
  sourceUrl: string;
  durationSeconds: number;
  width: number;
  height: number;
  frameRate: number;
  playerName: string | null;
  teamName: string | null;
  existingRenderId: string | null;
  onRenderId: (renderId: string) => Promise<void>;
  onPoll: () => Promise<void>;
}): Promise<string> {
  let renderId = existingRenderId;
  if (!renderId) {
    const clips = [
      {
        asset: {
          type: "video",
          src: sourceUrl,
          transcode: true,
          volume: 1,
        },
        start: 0,
        length: "auto",
        fit: "contain",
      },
    ];

    const lowerThird = [teamName, playerName].filter(Boolean).join("  ·  ");
    const tracks =
      lowerThird.length > 0
        ? [
            {
              clips: [
                {
                  asset: {
                    type: "rich-text",
                    text: lowerThird,
                    font: {
                      family: "Roboto",
                      size: Math.max(18, Math.min(54, Math.round(width * 0.028))),
                      weight: 700,
                      color: "#FFFFFF",
                      opacity: 1,
                    },
                    style: {
                      textTransform: "uppercase",
                      letterSpacing: 1.2,
                    },
                    background: {
                      color: "#0B0F0D",
                      opacity: 0.82,
                      borderRadius: 4,
                      wrap: true,
                      padding: 12,
                    },
                    align: { horizontal: "left", vertical: "middle" },
                  },
                  start: 0,
                  length: Math.min(4, durationSeconds),
                  width: Math.min(1600, Math.round(width * 0.9)),
                  height: Math.max(100, Math.min(200, Math.round(height * 0.15))),
                  position: "bottomLeft",
                  offset: { x: 0.035, y: 0.07 },
                },
              ],
            },
            { clips },
          ]
        : [{ clips }];

    const scale = Math.min(1, 1920 / Math.max(width, height), 1080 / Math.min(width, height));
    const request = {
      timeline: {
        background: "#000000",
        cache: false,
        tracks,
      },
      output: {
        format: "mp4",
        size: {
          width: Math.max(2, Math.floor(width * scale / 2) * 2),
          height: Math.max(2, Math.floor(height * scale / 2) * 2),
        },
        fps: selectFrameRate(frameRate),
        quality: "high",
        destinations: [{ provider: "shotstack", exclude: true }],
      },
    };

    // Not retried (a duplicate POST could start a second paid render), but
    // bounded end to end, including reading the body.
    const response = await withDeadline("shotstack:render", SHOTSTACK_REQUEST_TIMEOUT_MS, async (signal) =>
      readShotstackResponse(await requestShotstack("/edit/v1/render", {
        method: "POST",
        body: JSON.stringify(request),
        signal,
      })));
    if (!response.ok) {
      logger.error(
        { status: response.status, shotstackError: response.text.slice(0, 500) },
        "Shotstack rejected the render request",
      );
      throw new Error(`SHOTSTACK_HTTP_${response.status}`);
    }
    if (response.json === null) throw new Error("SHOTSTACK_RENDER_RESPONSE_INVALID");

    const envelope = response.json as ShotstackEnvelope<RenderResponse>;
    if (envelope.success === false) throw new Error("SHOTSTACK_RENDER_REJECTED");
    renderId = envelope.response?.id ?? "";
    if (!renderId) throw new Error("SHOTSTACK_RENDER_ID_MISSING");
    await onRenderId(renderId);
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < 15 * 60 * 1000) {
    const response = await requestShotstackWithRetry(
      `/edit/v1/render/${encodeURIComponent(renderId)}?data=false`,
      { method: "GET" },
    );
    if (!response.ok) throw new Error(`SHOTSTACK_HTTP_${response.status}`);

    const envelope = response.json as ShotstackEnvelope<RenderResponse>;
    if (envelope.success === false) throw new Error("SHOTSTACK_RENDER_STATUS_FAILED");
    const result = envelope.response;
    if (result?.status === "done" && result.url) return result.url;
    if (result?.status === "failed") {
      logger.error(
        { renderId, shotstackError: result.error?.slice(0, 500) ?? null },
        "Shotstack render failed",
      );
      throw new Error("SHOTSTACK_RENDER_FAILED");
    }

    await onPoll();
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  }

  throw new Error("SHOTSTACK_RENDER_TIMEOUT");
}

const SHOTSTACK_REQUEST_TIMEOUT_MS = 60_000;

class ShotstackTransientStatus extends Error {
  constructor(readonly status: number) {
    super(`SHOTSTACK_HTTP_${status}`);
    this.name = "ShotstackTransientStatus";
  }
}

type ShotstackResult = { ok: boolean; status: number; text: string; json: unknown };

async function readShotstackResponse(response: Response): Promise<ShotstackResult> {
  const text = await response.text();
  let json: unknown = null;
  if (text.trim()) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { ok: response.ok, status: response.status, text, json };
}

/**
 * For idempotent requests only (status polls, upload-URL requests, deletes).
 * The body is read and parsed inside the deadline, so a stalled body is
 * cut off and retried. Network errors, timeouts, 429, 5xx and malformed
 * successful JSON are retried; other statuses are returned unchanged.
 */
export async function requestShotstackWithRetry(
  apiPath: string,
  init: RequestInit,
  send: (apiPath: string, init: RequestInit) => Promise<Response> = requestShotstack,
  options: { timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ShotstackResult> {
  return resilientCall(`shotstack:${init.method ?? "GET"}`, async (signal) => {
    const result = await readShotstackResponse(await send(apiPath, { ...init, signal }));
    if (result.status === 429 || result.status >= 500) {
      throw new ShotstackTransientStatus(result.status);
    }
    if (result.ok && init.method !== "DELETE" && result.json === null) {
      throw new SyntaxError("SHOTSTACK_INVALID_JSON");
    }
    return result;
  }, {
    sleep: options.sleep,
    attempts: 4,
    timeoutMs: options.timeoutMs ?? SHOTSTACK_REQUEST_TIMEOUT_MS,
    onRetry: ({ attempt, error, delayMs }) => logger.warn(
      { apiPath: apiPath.split("/").slice(0, 4).join("/"), attempt, delayMs,
        errorCode: error instanceof Error ? error.message.slice(0, 120) : null },
      "Retrying Shotstack request",
    ),
  });
}

async function requestShotstack(
  apiPath: string,
  init: RequestInit,
): Promise<Response> {
  const apiKey = process.env.SHOTSTACK_API_KEY;
  const signal = init.signal ?? AbortSignal.timeout(SHOTSTACK_REQUEST_TIMEOUT_MS);
  if (!apiKey) {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return connectors.proxy("shotstack", apiPath, {
      method: init.method as "GET" | "POST" | "DELETE",
      headers,
      signal,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
  }

  const headers = new Headers(init.headers);
  headers.set("x-api-key", apiKey);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(new URL(apiPath, "https://api.shotstack.io"), {
    ...init,
    headers,
    redirect: "error",
    signal,
  });
}

/**
 * Downloads the render to a file unique to this call, so a cancelled attempt
 * that is still winding down can never write over a successor's output.
 * The parent signal stops the transfer and any further retries.
 */
export async function downloadShotstackOutput(
  url: string,
  jobId: string,
  { signal: parentSignal, resultDir = path.resolve(process.cwd(), ".data", "matchday-ai", "renders"),
    fetchImpl = fetch, sleep }: {
    signal?: AbortSignal;
    resultDir?: string;
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<string> {
  return resilientCall("shotstack:download", (signal) => downloadOnce(url, jobId, signal, resultDir, fetchImpl), {
    attempts: 3,
    timeoutMs: 9 * 60 * 1000,
    parentSignal,
    sleep,
  });
}

async function downloadOnce(
  url: string,
  jobId: string,
  signal: AbortSignal,
  resultDir: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    (!parsed.hostname.endsWith(".shotstack.io") &&
      !parsed.hostname.endsWith(".amazonaws.com"))
  ) {
    throw new Error("SHOTSTACK_OUTPUT_URL_INVALID");
  }

  const response = await fetchImpl(parsed, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8 * 60 * 1000)]),
  });
  if (!response.ok || !response.body) {
    throw new Error(`SHOTSTACK_OUTPUT_HTTP_${response.status}`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > 500 * 1024 * 1024) {
    throw new Error("SHOTSTACK_OUTPUT_TOO_LARGE");
  }

  await mkdir(resultDir, { recursive: true });
  const outputPath = path.join(resultDir, `${jobId}-${randomUUID()}.mp4`);
  let receivedBytes = 0;
  const sizeGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > 500 * 1024 * 1024) {
        callback(new Error("SHOTSTACK_OUTPUT_TOO_LARGE"));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(response.body as never),
      sizeGuard,
      createWriteStream(outputPath, { flags: "wx" }),
      { signal },
    );
    if (receivedBytes === 0) throw new Error("SHOTSTACK_OUTPUT_EMPTY");
  } catch (error) {
    await rm(outputPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return outputPath;
}

function selectFrameRate(input: number): number {
  const supported = [12, 15, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
  return supported.reduce((closest, value) =>
    Math.abs(value - input) < Math.abs(closest - input) ? value : closest,
  );
}
