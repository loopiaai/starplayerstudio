import { getStripeSync } from "./stripeClient";

export class WebhookHandlers {
  static async processWebhook(payload: Buffer, signature: string): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error("STRIPE_WEBHOOK_BODY_NOT_RAW");
    }
    const sync = await getStripeSync();
    await sync.processWebhook(payload, signature);
  }
}
