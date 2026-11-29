import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  deletePrivateObject,
  ensureLocalPrivateSource,
  uploadLocalFileToPrivateStorage,
} from "../src/lib/commentaryStorage";
import { probeVideo } from "../src/lib/mediaTools";

const directory = path.resolve(import.meta.dirname, "../../../generated-artifacts/source-recovery", randomUUID());
let objectPath: string | undefined;
try {
  await mkdir(directory, { recursive: true });
  const original = path.join(directory, "original.mp4");
  const cache = path.join(directory, "source-video");
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
    "-i", "color=c=green:s=320x240:r=25:d=12",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", original,
  ]);
  const complete = await readFile(original);
  objectPath = await uploadLocalFileToPrivateStorage(original, "source-recovery-test", "video/mp4", "sources");
  // A legacy interrupted download left a nonempty destination that was
  // previously accepted by fileExists().
  await writeFile(cache, complete.subarray(0, 128));
  await ensureLocalPrivateSource(objectPath, complete.length, cache);
  assert.deepEqual(await readFile(cache), complete);
  assert.equal((await probeVideo(cache)).durationSeconds, 12);
  // A hard stop with the new implementation leaves only a .partial file.
  await rm(cache);
  await writeFile(`${cache}.interrupted.partial`, complete.subarray(0, 128));
  await ensureLocalPrivateSource(objectPath, complete.length, cache);
  assert.deepEqual(await readFile(cache), complete);
  // Invalid stored byte counts must not publish a reusable cache entry.
  await rm(cache);
  await assert.rejects(
    ensureLocalPrivateSource(objectPath, complete.length + 1, cache),
    /PRIVATE_MEDIA_SIZE_MISMATCH/,
  );
  await assert.rejects(stat(cache), { code: "ENOENT" });
  await ensureLocalPrivateSource(objectPath, complete.length, cache);
  assert.deepEqual(await readFile(cache), complete);
  console.log("PASS: repaired a truncated source cache, ignored interrupted temporary data, rejected mismatched sizes without publishing, and recovered complete playable footage.");
} finally {
  if (objectPath) await deletePrivateObject(objectPath);
  await rm(directory, { recursive: true, force: true });
}
