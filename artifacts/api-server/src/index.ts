import app from "./app";
import { logger } from "./lib/logger";
import { startCommentaryWorker } from "./lib/commentaryPipeline";
import { runMigrations } from "stripe-replit-sync";
import { getStripeSync } from "./lib/stripeClient";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function initializeStripe(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for the Stripe payment flow.");
  }

  await runMigrations({ databaseUrl });
  const stripeSync = await getStripeSync();
  const domain = process.env.REPLIT_DOMAINS
    ?.split(",")
    .map((value) => value.trim())
    .find(Boolean);
  if (!domain) {
    throw new Error("A Replit app domain is required to configure Stripe webhooks.");
  }
  const webhookUrl = `https://${domain.replace(/^https?:\/\//, "")}/api/stripe/webhook`;
  await stripeSync.findOrCreateManagedWebhook(webhookUrl);
  void stripeSync
    .syncBackfill({ object: "all" })
    .then((result) => {
      logger.info({ synced: result }, "Stripe account data synchronized");
    })
    .catch((error: unknown) => {
      logger.error(
        { errorName: error instanceof Error ? error.name : "UnknownError" },
        "Stripe account data synchronization failed",
      );
    });
}

await initializeStripe();

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  startCommentaryWorker();
  logger.info({ port }, "Server listening");
});
