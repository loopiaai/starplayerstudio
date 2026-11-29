import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(
  new URL("../src/lib/commentaryUploadErrors.ts", import.meta.url), "utf8",
), { loader: "ts", format: "cjs" });
const module = { exports: {} };
new Function("module", "exports", code)(module, module.exports);
const { describeUploadFailure } = module.exports;

test("missing ffprobe is a service failure, not an invalid video", () => {
  const result = describeUploadFailure(
    Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" }), "probe",
  );
  assert.equal(result.status, 503);
  assert.equal(result.log.errorCode, "ENOENT");
  assert.equal(result.log.validationStage, "probe");
  assert.match(result.message, /haven’t been charged/);
});

test("unreadable videos still fail validation before checkout", () => {
  for (const code of [1, "INVALID_VIDEO_METADATA"]) {
    assert.equal(describeUploadFailure({ code }, "probe").status, 422);
  }
});

test("timeouts and unavailable storage or database are service failures", () => {
  assert.equal(describeUploadFailure({ code: 1, killed: true, signal: "SIGTERM" }, "probe").status, 503);
  for (const stage of ["metadata", "download", "seal", "save"]) {
    const result = describeUploadFailure(new Error("PRIVATE_MEDIA_GET_HTTP_503"), stage);
    assert.equal(result.status, 503);
    assert.equal(result.log.validationStage, stage);
    assert.equal(result.log.errorReason, "PRIVATE_MEDIA_GET_HTTP_503");
  }
});

test("logs omit signed URLs, paths and raw child process errors", () => {
  const secret = "https://storage.example/private-name?signature=secret";
  const result = describeUploadFailure({
    name: "Error", code: "ENOENT", message: secret, stderr: secret, path: secret,
  }, "probe");
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal(result.log.errorReason, undefined);
});
