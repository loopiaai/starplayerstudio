import Stripe from "stripe";
import { ReplitConnectors } from "@replit/connectors-sdk";

const connectors = new ReplitConnectors();
const stripe = new Stripe("replit-connector-managed", {
  httpClient: Stripe.createFetchHttpClient(connectors.createProxyFetch("stripe")),
});

export async function getUncachableStripeClient(): Promise<Stripe> {
  return stripe;
}
