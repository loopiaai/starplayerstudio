import type Stripe from "stripe";
import { pool } from "@workspace/db";
import { getStripeSync, getUncachableStripeClient } from "./stripeClient";
import { logger } from "./logger";

export const COMMENTARY_PRICE_LOOKUP_KEY = "star_player_commentary_249_gbp";
export const COMMENTARY_PRICE_AMOUNT = 249;
export const COMMENTARY_PRICE_CURRENCY = "gbp";

type CheckoutJob = {
  id: string;
  ownerId: string;
  uploadId: string;
  stripeCheckoutSessionId: string | null;
};

export type CheckoutCreation = {
  session: Stripe.Checkout.Session;
  checkoutUrl: string | null;
};

export async function createOrReuseCommentaryCheckout(
  job: CheckoutJob,
  origin: string,
): Promise<CheckoutCreation> {
  const stripe = await getUncachableStripeClient();
  const prices = await stripe.prices.list({
    lookup_keys: [COMMENTARY_PRICE_LOOKUP_KEY],
    active: true,
    limit: 10,
  });
  const price = prices.data.find(
    (candidate) =>
      candidate.active &&
      candidate.unit_amount === COMMENTARY_PRICE_AMOUNT &&
      candidate.currency === COMMENTARY_PRICE_CURRENCY &&
      candidate.recurring === null,
  );
  if (!price) {
    throw new Error("STRIPE_COMMENTARY_PRICE_UNAVAILABLE");
  }

  let previous: Stripe.Checkout.Session | null = null;
  if (job.stripeCheckoutSessionId) {
    previous = await stripe.checkout.sessions.retrieve(job.stripeCheckoutSessionId);
    if (
      previous.status === "open" &&
      previous.expires_at > Math.floor(Date.now() / 1000) &&
      previous.url &&
      !previous.managed_payments?.enabled &&
      !previous.adaptive_pricing?.enabled
    ) {
      return { session: previous, checkoutUrl: previous.url };
    }
    if (previous.status === "complete" && previous.payment_status === "paid") {
      return { session: previous, checkoutUrl: null };
    }
    // Retire incompatible open sessions before offering a replacement, so
    // customers never have two payable checkouts for the same clip.
    if (previous.status === "open") await stripe.checkout.sessions.expire(previous.id);
  }

  const metadata = {
    job_id: job.id,
    owner_id: job.ownerId,
    upload_id: job.uploadId,
    price_lookup_key: COMMENTARY_PRICE_LOOKUP_KEY,
  };
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      // This product uses standard fixed-price Checkout. The connected account
      // may default to Managed Payments, which rejects our card-only policy
      // and can change tax/total handling beyond the verified £2.49 contract.
      managed_payments: { enabled: false },
      adaptive_pricing: { enabled: false },
      allowed_payment_method_types: ["card"],
      line_items: [{ price: price.id, quantity: 1 }],
      client_reference_id: job.id,
      metadata,
      payment_intent_data: { metadata },
      success_url: `${origin}/jobs/${encodeURIComponent(job.id)}?payment=success`,
      cancel_url: `${origin}/jobs/${encodeURIComponent(job.id)}?payment=cancelled`,
    },
    {
      // Do not reuse a cached failure from the former account-default policy.
      idempotencyKey: `commentary-checkout-gbp-${job.id}-${previous?.id ?? "first"}`,
    },
  );
  if (!session.url) throw new Error("STRIPE_CHECKOUT_URL_MISSING");
  return { session, checkoutUrl: session.url };
}

export function isVerifiedPaidCommentaryCheckout(input: {
  jobId: string;
  ownerId: string;
  uploadId: string;
  checkoutSessionId: string;
  sessionId: string;
  expectedLivemode: boolean | null;
  status: string | null;
  paymentStatus: string | null;
  mode: string | null;
  amountTotal: number | null;
  currency: string | null;
  livemode: boolean | null;
  metadata: unknown;
}): boolean {
  const metadata =
    input.metadata && typeof input.metadata === "object"
      ? (input.metadata as Record<string, unknown>)
      : {};
  return (
    input.checkoutSessionId === input.sessionId &&
    input.status === "complete" &&
    input.paymentStatus === "paid" &&
    input.mode === "payment" &&
    input.amountTotal === COMMENTARY_PRICE_AMOUNT &&
    input.currency === COMMENTARY_PRICE_CURRENCY &&
    input.expectedLivemode !== null &&
    input.livemode === input.expectedLivemode &&
    metadata.job_id === input.jobId &&
    metadata.owner_id === input.ownerId &&
    metadata.upload_id === input.uploadId &&
    metadata.price_lookup_key === COMMENTARY_PRICE_LOOKUP_KEY
  );
}

/** Recover delayed/missed webhooks from authenticated Stripe API data, never
 * from the return URL. Sync owns the mirror; the same strict gate runs below. */
export async function refreshPendingCommentaryPayments(): Promise<void> {
  const { rows } = await pool.query<{ stripe_checkout_session_id: string }>(
    `WITH pending AS (
       SELECT id FROM commentary_jobs
       WHERE status = 'awaiting_payment'
         AND stripe_checkout_session_id IS NOT NULL
         AND updated_at < NOW() - INTERVAL '30 seconds'
       ORDER BY updated_at
       LIMIT 10
       FOR UPDATE SKIP LOCKED
     )
     UPDATE commentary_jobs AS job SET updated_at = NOW()
     FROM pending WHERE job.id = pending.id
     RETURNING job.stripe_checkout_session_id`,
  );
  if (!rows.length) return;
  const sync = await getStripeSync();
  for (const row of rows) {
    try {
      await sync.syncSingleEntity(row.stripe_checkout_session_id);
    } catch (error) {
      logger.error(
        { errorName: error instanceof Error ? error.name : "UnknownError" },
        "Authenticated Stripe checkout refresh will be retried",
      );
    }
  }
}

export async function queueVerifiedPaidCommentaryJobs(): Promise<void> {
  const { rows } = await pool.query<{
    id: string;
    owner_id: string;
    upload_id: string;
    stripe_checkout_session_id: string;
    checkout_id: string;
    stripe_checkout_livemode: boolean | null;
    status: string | null;
    payment_status: string | null;
    mode: string | null;
    amount_total: number | null;
    currency: string | null;
    livemode: boolean | null;
    metadata: unknown;
    payment_intent: string | null;
  }>(
    `SELECT
      job.id,
      job.owner_id,
      job.upload_id,
      job.stripe_checkout_session_id,
      job.stripe_checkout_livemode,
      checkout.id AS checkout_id,
      checkout.status,
      checkout.payment_status,
      checkout.mode,
      checkout.amount_total,
      checkout.currency,
      checkout.livemode,
      checkout.metadata,
      checkout.payment_intent
    FROM commentary_jobs AS job
    INNER JOIN stripe.checkout_sessions AS checkout
      ON checkout.id = job.stripe_checkout_session_id
    WHERE job.status = 'awaiting_payment'
      AND job.stripe_checkout_session_id IS NOT NULL`,
  );

  for (const row of rows) {
    if (
      !isVerifiedPaidCommentaryCheckout({
        jobId: row.id,
        ownerId: row.owner_id,
        uploadId: row.upload_id,
        checkoutSessionId: row.stripe_checkout_session_id,
        sessionId: row.checkout_id,
        expectedLivemode: row.stripe_checkout_livemode,
        status: row.status,
        paymentStatus: row.payment_status,
        mode: row.mode,
        amountTotal: row.amount_total,
        currency: row.currency,
        livemode: row.livemode,
        metadata: row.metadata,
      })
    ) {
      continue;
    }

    const result = await pool.query(
      `UPDATE commentary_jobs
       SET status = 'queued',
           stage = 'queued',
           paid_at = COALESCE(paid_at, NOW()),
           stripe_payment_intent_id = $1,
           updated_at = NOW()
       WHERE id = $2
         AND owner_id = $3
         AND status = 'awaiting_payment'
         AND stripe_checkout_session_id = $4
         AND stripe_checkout_livemode = $5
       RETURNING id`,
      [
        row.payment_intent,
        row.id,
        row.owner_id,
        row.stripe_checkout_session_id,
        row.stripe_checkout_livemode,
      ],
    );
    if (result.rowCount) {
      logger.info(
        { jobId: row.id },
        "Verified Stripe payment; commentary job queued",
      );
    }
  }
}

/**
 * Full automatic refund for a paid clip that turned out to have no football
 * in it. Idempotent per job (Stripe idempotency key). The job is marked
 * unpaid afterwards, so a "free retry" cannot generate it without payment.
 */
export async function refundCommentaryJob(jobId: string): Promise<void> {
  const { rows } = await pool.query<{ stripe_payment_intent_id: string | null }>(
    "SELECT stripe_payment_intent_id FROM commentary_jobs WHERE id = $1",
    [jobId],
  );
  const paymentIntent = rows[0]?.stripe_payment_intent_id;
  if (!paymentIntent) throw new Error("REFUND_NO_PAYMENT_INTENT");
  const stripe = await getUncachableStripeClient();
  await stripe.refunds.create(
    { payment_intent: paymentIntent, reason: "requested_by_customer", metadata: { jobId, cause: "no_football_in_clip" } },
    { idempotencyKey: `star-player-refund-${jobId}` },
  );
  await pool.query("UPDATE commentary_jobs SET paid_at = NULL, updated_at = NOW() WHERE id = $1", [jobId]);
  logger.info({ jobId }, "Refunded clip with no football");
}
