import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(
  new URL("../src/lib/stripeConnectionSelection.ts", import.meta.url), "utf8",
), { loader: "ts", format: "cjs" });
const module = { exports: {} };
new Function("module", "exports", code)(module, module.exports);
const { stripeConnectionSelection } = module.exports;

test("Preview explicitly selects the configured sandbox connection", () => {
  assert.deepEqual(stripeConnectionSelection("development", " conn_sandbox "), {
    connectionId: "conn_sandbox",
  });
});

test("production ignores a development connection and preserves its existing routing", () => {
  assert.equal(stripeConnectionSelection("production", "conn_sandbox"), undefined);
});

test("an unconfigured development selection preserves existing connector routing", () => {
  assert.equal(stripeConnectionSelection("development", undefined), undefined);
  assert.equal(stripeConnectionSelection("development", "  "), undefined);
});
