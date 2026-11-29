import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Storage capabilities stay server-side, except a 15-minute staged PUT URL. */
export class PrivateMediaNotFoundError extends Error {
  constructor() {
    super("PRIVATE_MEDIA_NOT_FOUND");
    this.name = "PrivateMediaNotFoundError";
  }
}

type PrivateMetadata = { size: number; contentType: string };

export async function createPrivateUploadUrl(): Promise<{
  uploadURL: string; objectPath: string;
}> {
  const objectPath = `/objects/uploads/${randomUUID()}`;
  return { uploadURL: await signPrivateObject(objectPath, "PUT"), objectPath };
}

export async function getPrivateObjectMetadata(objectPath: string): Promise<PrivateMetadata> {
  const response = await requestPrivateObject(objectPath, "HEAD");
  return {
    size: Number(response.headers.get("content-length")),
    contentType: response.headers.get("content-type") || "application/octet-stream",
  };
}

export async function readPrivateObject(
  objectPath: string,
  range?: { start: number; end: number },
): Promise<Response> {
  return requestPrivateObject(objectPath, "GET", range
    ? { Range: `bytes=${range.start}-${range.end}` }
    : undefined);
}

export async function downloadPrivateObject(
  objectPath: string,
  destinationPath: string,
  maxBytes = 110 * 1024 * 1024,
  expectedBytes?: number,
): Promise<void> {
  const response = await readPrivateObject(objectPath);
  if (!response.body) throw new Error("PRIVATE_MEDIA_EMPTY");
  // A hard process stop bypasses catch/finally. Only a verified, atomically
  // published file may occupy the reusable destination name.
  const temporaryPath = `${destinationPath}.${randomUUID()}.partial`;
  try {
    const contentLength = Number(response.headers.get("content-length"));
    if (
      !Number.isSafeInteger(contentLength) || contentLength < 1 ||
      contentLength > maxBytes ||
      (expectedBytes !== undefined && contentLength !== expectedBytes)
    ) throw new Error("PRIVATE_MEDIA_SIZE_MISMATCH");
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > maxBytes ? new Error("PRIVATE_MEDIA_TOO_LARGE") : null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      limit,
      createWriteStream(temporaryPath, { flags: "wx" }),
    );
    if (bytes !== contentLength || (expectedBytes !== undefined && bytes !== expectedBytes)) {
      throw new Error("PRIVATE_MEDIA_SIZE_MISMATCH");
    }
    await rename(temporaryPath, destinationPath);
  } catch (error) {
    await response.body.cancel().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function ensureLocalPrivateSource(
  objectPath: string,
  expectedBytes: number,
  destinationPath: string,
): Promise<void> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1) {
    throw new Error("PRIVATE_MEDIA_SIZE_INVALID");
  }
  try {
    const cached = await stat(destinationPath);
    if (cached.isFile() && cached.size === expectedBytes) return;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  // Also repairs partial destination files left by the previous implementation.
  await rm(destinationPath, { force: true });
  await downloadPrivateObject(objectPath, destinationPath, expectedBytes, expectedBytes);
}

export async function uploadLocalFileToPrivateStorage(
  localPath: string,
  ownerId: string,
  contentType: string,
  purpose: "sources" | "rendered" = "rendered",
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("OPERATION_CANCELLED");
  // Ownership is authoritative in the upload/job row, never inferred from a
  // caller-provided object path. This bucket namespace has no public serving route.
  if (!ownerId) throw new Error("PRIVATE_MEDIA_OWNER_REQUIRED");
  const objectPath = `/objects/${purpose}/${randomUUID()}.mp4`;
  const size = (await stat(localPath)).size;
  const url = await signPrivateObject(objectPath, "PUT");
  try {
    const response = await fetch(url, {
      method: "PUT",
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(size),
        "Cache-Control": "private, no-store",
      },
      body: Readable.toWeb(createReadStream(localPath)),
      duplex: "half",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5 * 60 * 1000)])
        : AbortSignal.timeout(5 * 60 * 1000),
    } as RequestInit);
    await response.body?.cancel();
    if (!response.ok) throw new Error(`PRIVATE_MEDIA_WRITE_HTTP_${response.status}`);
    if ((await getPrivateObjectMetadata(objectPath)).size !== size) {
      throw new Error("PRIVATE_MEDIA_SIZE_MISMATCH");
    }
  } catch (error) {
    await deletePrivateObject(objectPath).catch(() => undefined);
    throw error;
  }
  return objectPath;
}

export async function deletePrivateObject(objectPath: string): Promise<void> {
  try {
    const response = await requestPrivateObject(objectPath, "DELETE");
    await response.body?.cancel();
  } catch (error) {
    if (!(error instanceof PrivateMediaNotFoundError)) throw error;
  }
}

export async function privateObjectExists(objectPath: string): Promise<boolean> {
  try {
    await getPrivateObjectMetadata(objectPath);
    return true;
  } catch (error) {
    if (error instanceof PrivateMediaNotFoundError) return false;
    throw error;
  }
}

async function requestPrivateObject(
  objectPath: string,
  method: "HEAD" | "GET" | "DELETE",
  headers?: Record<string, string>,
): Promise<Response> {
  const response = await fetch(await signPrivateObject(objectPath, method), {
    method,
    headers,
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 404) throw new PrivateMediaNotFoundError();
  throw new Error(`PRIVATE_MEDIA_${method}_HTTP_${response.status}`);
}

async function signPrivateObject(
  objectPath: string,
  method: "HEAD" | "GET" | "PUT" | "DELETE",
): Promise<string> {
  if (
    !/^\/objects\/[a-zA-Z0-9._/-]+$/.test(objectPath) ||
    objectPath.includes("..") || objectPath.includes("//")
  ) throw new PrivateMediaNotFoundError();
  const privateDir = process.env.PRIVATE_OBJECT_DIR?.replace(/^\/+|\/+$/g, "");
  if (!privateDir) throw new Error("PRIVATE_STORAGE_NOT_CONFIGURED");
  const [bucketName, ...prefix] = privateDir.split("/");
  if (!bucketName || !prefix.length) throw new Error("PRIVATE_STORAGE_PATH_INVALID");
  const response = await fetch("http://127.0.0.1:1106/object-storage/signed-object-url", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bucket_name: bucketName,
      object_name: `${prefix.join("/")}/${objectPath.slice("/objects/".length)}`,
      method,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`PRIVATE_STORAGE_SIGN_HTTP_${response.status}`);
  const data = await response.json() as { signed_url?: unknown };
  if (typeof data.signed_url !== "string" || !data.signed_url.startsWith("https://")) {
    throw new Error("PRIVATE_STORAGE_SIGN_RESPONSE_INVALID");
  }
  return data.signed_url;
}
