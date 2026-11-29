import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { PrivateMediaNotFoundError, getPrivateObjectMetadata, readPrivateObject } from "./commentaryStorage";
import { parseMediaRange } from "./mediaRange";

/** Only call after the owning database record has passed authentication. */
export async function sendPrivateObject(
  request: Request,
  response: Response,
  objectPath: string,
): Promise<void> {
  try {
    const metadata = await getPrivateObjectMetadata(objectPath);
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size < 1) {
      response.status(404).end();
      return;
    }
    response.setHeader("Cache-Control", "private, no-store, max-age=0");
    response.setHeader("Content-Type", metadata.contentType || "video/mp4");
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const range = parseMediaRange(request.headers.range, size);
    if (range === "invalid") {
      response.setHeader("Content-Range", `bytes */${size}`);
      response.status(416).end();
      return;
    }
    response.setHeader("Content-Length", range ? range.end - range.start + 1 : size);
    if (range) {
      response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      response.status(206);
    }
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const upstream = await readPrivateObject(objectPath, range || undefined);
    if (!upstream.body) throw new Error("PRIVATE_MEDIA_EMPTY");
    if (range && upstream.status !== 206) {
      await upstream.body.cancel();
      throw new Error("PRIVATE_MEDIA_RANGE_UNAVAILABLE");
    }
    const stream = Readable.fromWeb(upstream.body as ReadableStream<Uint8Array>);
    response.once("close", () => stream.destroy());
    stream.on("error", (error: Error) => {
      request.log.error({ errorName: error.name }, "Could not stream private video");
      if (!response.headersSent) {
        response.removeHeader("Content-Length");
        response.removeHeader("Content-Range");
        response.status(503).end();
      } else response.destroy();
    });
    stream.pipe(response);
  } catch (error) {
    request.log.warn(
      { errorName: error instanceof Error ? error.name : "UnknownError" },
      "Private media could not be retrieved",
    );
    if (!response.headersSent) {
      response.removeHeader("Content-Length");
      response.removeHeader("Content-Range");
      response.status(error instanceof PrivateMediaNotFoundError ? 404 : 503).end();
    } else response.destroy();
  }
}
