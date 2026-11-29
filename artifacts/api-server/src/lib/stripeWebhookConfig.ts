import type { StripeSync } from "stripe-replit-sync";

/**
 * The connector may point development and production at the same live account.
 * StripeSync replaces orphaned managed webhooks, so a local restart must never
 * replace the published app's payment notification endpoint.
 * Development still has authenticated payment reconciliation as a fallback.
 */
export async function configureProductionStripeWebhook(
  sync: Pick<StripeSync, "findOrCreateManagedWebhook">,
  environment: string | undefined,
  domains: string | undefined,
): Promise<void> {
  if (environment !== "production") return;
  const domain = domains?.split(",").map((value) => value.trim()).find(Boolean);
  if (!domain) {
    throw new Error("A Replit app domain is required to configure Stripe webhooks.");
  }
  const webhookUrl = `https://${domain.replace(/^https?:\/\//, "")}/api/stripe/webhook`;
  await sync.findOrCreateManagedWebhook(webhookUrl);
}
