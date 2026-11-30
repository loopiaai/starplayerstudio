import Stripe from "stripe";
import { StripeSync } from "stripe-replit-sync";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { logger } from "./logger";
import { stripeConnectionSelection } from "./stripeConnectionSelection";

// The connected account keeps its credentials inside the proxy.
const connectors = new ReplitConnectors();
const stripe = new Stripe("replit-connector-managed", {
  httpClient: Stripe.createFetchHttpClient(connectors.createProxyFetch(
    "stripe",
    stripeConnectionSelection(process.env.NODE_ENV, process.env.STRIPE_DEVELOPMENT_CONNECTION_ID),
  )),
});
let sync: StripeSync | undefined;

export async function getUncachableStripeClient(): Promise<Stripe> {
  return stripe;
}

export async function getStripeSync(): Promise<StripeSync> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for Stripe sync.");
  if (!sync) {
    sync = new StripeSync({
      poolConfig: { connectionString: databaseUrl, max: 3 },
      stripeSecretKey: "replit-connector-managed",
      logger,
    });
    // StripeSync exposes its Stripe client. All API requests use the same
    // authenticated proxy as checkout; webhook signatures remain verified by sync.
    sync.stripe = stripe as unknown as typeof sync.stripe;
  }
  return sync;
}
