import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import {
  ObjectNotFoundError,
  ObjectStorageService,
  objectStorageClient,
} from "./objectStorage";

const storage = new ObjectStorageService();

export async function createPrivateUploadUrl(): Promise<{
  uploadURL: string;
  objectPath: string;
}> {
  const uploadURL = await storage.getObjectEntityUploadURL();
  const objectPath = storage.normalizeObjectEntityPath(uploadURL);
  if (!objectPath.startsWith("/objects/")) {
    throw new Error("PRIVATE_UPLOAD_PATH_INVALID");
  }
  return { uploadURL, objectPath };
}

export async function getPrivateObjectFile(objectPath: string) {
  return storage.getObjectEntityFile(validateObjectPath(objectPath));
}

export async function downloadPrivateObject(
  objectPath: string,
  destinationPath: string,
): Promise<void> {
  const file = await getPrivateObjectFile(objectPath);
  try {
    await pipeline(file.createReadStream(), createWriteStream(destinationPath));
  } catch (error) {
    await rm(destinationPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function uploadLocalFileToPrivateStorage(
  localPath: string,
  ownerId: string,
  contentType: string,
): Promise<string> {
  const objectPath = `/objects/rendered/${randomUUID()}.mp4`;
  const file = getNewPrivateObjectFile(objectPath);
  await pipeline(
    createReadStream(localPath),
    file.createWriteStream({
      metadata: {
        contentType,
        cacheControl: "private, no-store",
      },
    }),
  );
  await storage.trySetObjectEntityAclPolicy(objectPath, {
    owner: ownerId,
    visibility: "private",
  });
  return objectPath;
}

export async function setPrivateObjectOwner(
  objectPath: string,
  ownerId: string,
): Promise<void> {
  await storage.trySetObjectEntityAclPolicy(objectPath, {
    owner: ownerId,
    visibility: "private",
  });
}

export async function deletePrivateObject(objectPath: string): Promise<void> {
  try {
    const file = await getPrivateObjectFile(objectPath);
    await file.delete({ ignoreNotFound: true });
  } catch (error) {
    if (!(error instanceof ObjectNotFoundError)) throw error;
  }
}

export async function privateObjectExists(objectPath: string): Promise<boolean> {
  try {
    await getPrivateObjectFile(objectPath);
    return true;
  } catch (error) {
    if (error instanceof ObjectNotFoundError) return false;
    throw error;
  }
}

function getNewPrivateObjectFile(objectPath: string) {
  const suffix = validateObjectPath(objectPath).slice("/objects/".length);
  const privateDir = storage
    .getPrivateObjectDir()
    .replace(/^\/+|\/+$/g, "");
  const [bucketName, ...objectParts] = `${privateDir}/${suffix}`
    .split("/")
    .filter(Boolean);
  if (!bucketName || objectParts.length === 0) {
    throw new Error("PRIVATE_OBJECT_DIR_INVALID");
  }
  return objectStorageClient.bucket(bucketName).file(objectParts.join("/"));
}

function validateObjectPath(objectPath: string): string {
  if (
    !/^\/objects\/[a-zA-Z0-9._/-]+$/.test(objectPath) ||
    objectPath.includes("..") ||
    objectPath.includes("//")
  ) {
    throw new ObjectNotFoundError();
  }
  return objectPath;
}
