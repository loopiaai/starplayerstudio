import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(
  new URL("../src/lib/stripeWebhookConfig.ts", import.meta.url), "utf8",
), { loader: "ts", format: "cjs" });
const module = { exports: {} };
new Function("module", "exports", code)(module, module.exports);
const { configureProductionStripeWebhook } = module.exports;

test("development never replaces a webhook on the shared live Stripe account", async () => {
  const calls = [];
  const sync = { findOrCreateManagedWebhook: async (url) => calls.push(url) };
  await configureProductionStripeWebhook(sync, "development", "preview.replit.dev");
  await configureProductionStripeWebhook(sync, undefined, undefined);
  assert.deepEqual(calls, []);
});

test("production configures its HTTPS webhook on the first deployed domain", async () => {
  const calls = [];
  const sync = { findOrCreateManagedWebhook: async (url) => calls.push(url) };
  await configureProductionStripeWebhook(sync, "production", " starplayer.studio,another.example ");
  assert.deepEqual(calls, ["https://starplayer.studio/api/stripe/webhook"]);
});

test("production fails explicitly if no deployed domain is available", async () => {
  await assert.rejects(
    () => configureProductionStripeWebhook({}, "production", undefined),
    /app domain is required/,
  );
});
