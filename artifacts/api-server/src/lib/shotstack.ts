import { ReplitConnectors } from "@replit/connectors-sdk";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";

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

    const response = await requestShotstack("/edit/v1/render", {
      method: "POST",
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error(`SHOTSTACK_HTTP_${response.status}`);

    const envelope = (await response.json()) as ShotstackEnvelope<RenderResponse>;
    if (envelope.success === false) throw new Error("SHOTSTACK_RENDER_REJECTED");
    renderId = envelope.response?.id ?? "";
    if (!renderId) throw new Error("SHOTSTACK_RENDER_ID_MISSING");
    await onRenderId(renderId);
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < 15 * 60 * 1000) {
    const response = await requestShotstack(
      `/edit/v1/render/${encodeURIComponent(renderId)}?data=false`,
      { method: "GET" },
    );
    if (!response.ok) throw new Error(`SHOTSTACK_HTTP_${response.status}`);

    const envelope = (await response.json()) as ShotstackEnvelope<RenderResponse>;
    if (envelope.success === false) throw new Error("SHOTSTACK_RENDER_STATUS_FAILED");
    const result = envelope.response;
    if (result?.status === "done" && result.url) return result.url;
    if (result?.status === "failed") throw new Error("SHOTSTACK_RENDER_FAILED");

    await onPoll();
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  }

  throw new Error("SHOTSTACK_RENDER_TIMEOUT");
}

async function requestShotstack(
  apiPath: string,
  init: RequestInit,
): Promise<Response> {
  const apiKey = process.env.SHOTSTACK_API_KEY;
  if (!apiKey) {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return connectors.proxy("shotstack", apiPath, {
      method: init.method as "GET" | "POST",
      headers,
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
    signal: AbortSignal.timeout(60_000),
  });
}

export async function downloadShotstackOutput(
  url: string,
  jobId: string,
): Promise<string> {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    (!parsed.hostname.endsWith(".shotstack.io") &&
      !parsed.hostname.endsWith(".amazonaws.com"))
  ) {
    throw new Error("SHOTSTACK_OUTPUT_URL_INVALID");
  }

  const response = await fetch(parsed, {
    signal: AbortSignal.timeout(8 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`SHOTSTACK_OUTPUT_HTTP_${response.status}`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > 500 * 1024 * 1024) {
    throw new Error("SHOTSTACK_OUTPUT_TOO_LARGE");
  }

  const resultDir = path.resolve(process.cwd(), ".data", "matchday-ai", "renders");
  await mkdir(resultDir, { recursive: true });
  const outputPath = path.join(resultDir, `${jobId}.mp4`);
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

  await pipeline(
    Readable.fromWeb(response.body as never),
    sizeGuard,
    createWriteStream(outputPath, { flags: "w" }),
  );
  if (receivedBytes === 0) throw new Error("SHOTSTACK_OUTPUT_EMPTY");
  return outputPath;
}

function selectFrameRate(input: number): number {
  const supported = [12, 15, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];
  return supported.reduce((closest, value) =>
    Math.abs(value - input) < Math.abs(closest - input) ? value : closest,
  );
}
