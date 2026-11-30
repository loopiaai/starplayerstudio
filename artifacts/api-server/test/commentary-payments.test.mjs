import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(
  new URL("../src/lib/commentaryPayments.ts", import.meta.url), "utf8",
), { loader: "ts", format: "cjs" });

function harness({ existing = null, rows = [], pending = [] } = {}) {
  const calls = { created: [], updates: [], retrieved: [], synced: [], expired: [] };
  let queued = false;
  const stripe = {
    prices: { list: async () => ({ data: [{ id: "price_fixed", active: true, unit_amount: 249, currency: "gbp", recurring: null }] }) },
    checkout: { sessions: {
      retrieve: async (id) => { calls.retrieved.push(id); return existing; },
      expire: async (id) => { calls.expired.push(id); },
      create: async (params, options) => {
        calls.created.push({ params, options });
        return { id: "cs_new", url: "https://checkout.stripe.com/test", status: "open", livemode: false };
      },
    } },
  };
  const module = { exports: {} };
  const deps = {
    "@workspace/db": { pool: { query: async (query, values) => {
      if (query.startsWith("WITH pending")) {
        assert.match(query, /INTERVAL '30 seconds'/);
        assert.match(query, /FOR UPDATE SKIP LOCKED/);
        assert.match(query, /LIMIT 10/);
        return { rows: pending };
      }
      if (query.startsWith("SELECT")) return { rows };
      calls.updates.push({ query, values });
      if (queued) return { rowCount: 0 };
      queued = true;
      return { rowCount: 1 };
    } } },
    "./stripeClient": {
      getUncachableStripeClient: async () => stripe,
      getStripeSync: async () => ({ syncSingleEntity: async (id) => { calls.synced.push(id); } }),
    },
    "./logger": { logger: { info() {}, error() {} } },
    "./guestSession": { isGuestUserId: (id) => typeof id === "string" && id.startsWith("guest_") },
  };
  new Function("require", "module", "exports", code)(
    (name) => { assert.ok(name in deps, `Unexpected import ${name}`); return deps[name]; },
    module, module.exports,
  );
  return { ...module.exports, stripe, calls };
}

const job = { id: "job_1", ownerId: "owner_1", uploadId: "upload_1", stripeCheckoutSessionId: null };
const valid = {
  jobId: job.id, ownerId: job.ownerId, uploadId: job.uploadId,
  checkoutSessionId: "cs_paid", sessionId: "cs_paid", expectedLivemode: false, livemode: false,
  status: "complete", paymentStatus: "paid", mode: "payment",
  amountTotal: 249, currency: "gbp",
  metadata: { job_id: job.id, owner_id: job.ownerId, upload_id: job.uploadId, price_lookup_key: "star_player_commentary_249_gbp" },
};

test("accepts only a paid one-time £2.49 GBP checkout for this clip and owner", () => {
  assert.equal(harness().isVerifiedPaidCommentaryCheckout(valid), true);
});

for (const [field, value] of Object.entries({
  status: "open", paymentStatus: "unpaid", mode: "subscription",
  amountTotal: 250, currency: "usd", livemode: true, expectedLivemode: null,
  ownerId: "someone_else", uploadId: "another_upload", jobId: "another_job", sessionId: "another_session",
  metadata: { ...valid.metadata, price_lookup_key: "another_price" },
})) {
  test(`rejects payment with mismatched ${field}`, () => {
    assert.equal(harness().isVerifiedPaidCommentaryCheckout({ ...valid, [field]: value }), false);
  });
}

test("checkout uses fixed server price, quantity one and stable idempotency", async () => {
  const h = harness();
  await h.createOrReuseCommentaryCheckout(job, "https://example.com");
  const { params, options } = h.calls.created[0];
  assert.deepEqual(params.line_items, [{ price: "price_fixed", quantity: 1 }]);
  assert.equal(params.mode, "payment");
  assert.deepEqual(params.managed_payments, { enabled: false });
  assert.deepEqual(params.adaptive_pricing, { enabled: false });
  assert.deepEqual(params.allowed_payment_method_types, ["card"]);
  assert.equal(params.metadata.owner_id, job.ownerId);
  assert.equal(params.success_url, "https://example.com/jobs/job_1?payment=success");
  assert.equal(params.cancel_url, "https://example.com/jobs/job_1?payment=cancelled");
  assert.equal(options.idempotencyKey, "commentary-checkout-gbp-job_1-first");
  await h.createOrReuseCommentaryCheckout(job, "https://example.com");
  assert.deepEqual(h.calls.created[0], h.calls.created[1]);
});

test("reuses open checkout rather than creating another charge opportunity", async () => {
  const h = harness({ existing: { id: "cs_open", status: "open", url: "https://checkout.stripe.com/existing", expires_at: 9999999999 } });
  const result = await h.createOrReuseCommentaryCheckout({ ...job, stripeCheckoutSessionId: "cs_open" }, "https://example.com");
  assert.equal(result.checkoutUrl, "https://checkout.stripe.com/existing");
  assert.equal(h.calls.created.length, 0);
});

test("completed payment never opens a second checkout", async () => {
  const h = harness({ existing: { id: "cs_paid", status: "complete", payment_status: "paid" } });
  const result = await h.createOrReuseCommentaryCheckout({ ...job, stripeCheckoutSessionId: "cs_paid" }, "https://example.com");
  assert.equal(result.checkoutUrl, null);
  assert.equal(h.calls.created.length, 0);
  assert.equal(h.calls.expired.length, 0);
});

test("replaces incompatible open sessions without leaving two payable checkouts", async () => {
  for (const policy of [
    { adaptive_pricing: { enabled: true } },
    { managed_payments: { enabled: true } },
  ]) {
    const h = harness({ existing: {
      id: "cs_policy", status: "open", url: "https://checkout.stripe.com/existing",
      expires_at: 9999999999, ...policy,
    } });
    await h.createOrReuseCommentaryCheckout({ ...job, stripeCheckoutSessionId: "cs_policy" }, "https://example.com");
    assert.deepEqual(h.calls.expired, ["cs_policy"]);
    assert.equal(h.calls.created.length, 1);
    assert.deepEqual(h.calls.created[0].params.adaptive_pricing, { enabled: false });
  }
});

test("expired checkout receives a distinct deterministic replacement", async () => {
  const h = harness({ existing: { id: "cs_expired", status: "expired" } });
  await h.createOrReuseCommentaryCheckout({ ...job, stripeCheckoutSessionId: "cs_expired" }, "https://example.com");
  assert.equal(h.calls.created[0].options.idempotencyKey, "commentary-checkout-gbp-job_1-cs_expired");
});

test("missing or incorrect fixed price fails closed", async () => {
  const h = harness();
  h.stripe.prices.list = async () => ({ data: [] });
  await assert.rejects(() => h.createOrReuseCommentaryCheckout(job, "https://example.com"), /STRIPE_COMMENTARY_PRICE_UNAVAILABLE/);
  assert.equal(h.calls.created.length, 0);
});

test("payment reconciliation uses an atomic conditional update against the exact session", async () => {
  const row = {
    id: valid.jobId, owner_id: valid.ownerId, upload_id: valid.uploadId,
    stripe_checkout_session_id: valid.checkoutSessionId, stripe_checkout_livemode: false,
    checkout_id: valid.sessionId,
    status: valid.status, payment_status: valid.paymentStatus, mode: valid.mode,
    amount_total: valid.amountTotal, currency: valid.currency, livemode: false,
    metadata: valid.metadata, payment_intent: "pi_paid",
  };
  const h = harness({ rows: [row] });
  await h.queueVerifiedPaidCommentaryJobs();
  await h.queueVerifiedPaidCommentaryJobs();
  for (const update of h.calls.updates) {
    assert.match(update.query, /status = 'awaiting_payment'/);
    assert.match(update.query, /stripe_checkout_session_id = \$4/);
    assert.deepEqual(update.values, ["pi_paid", "job_1", "owner_1", "cs_paid", false]);
  }
  const unpaid = harness({ rows: [{ ...row, payment_status: "unpaid" }] });
  await unpaid.queueVerifiedPaidCommentaryJobs();
  assert.equal(unpaid.calls.updates.length, 0);
});

test("missed webhook recovery asks authenticated Stripe sync for the saved session", async () => {
  const h = harness({ pending: [{ stripe_checkout_session_id: "cs_saved" }] });
  await h.refreshPendingCommentaryPayments();
  assert.deepEqual(h.calls.synced, ["cs_saved"]);
  assert.equal(h.calls.updates.length, 0, "Refreshing never marks a job paid on its own");
});

test("no pending checkout causes no fallback Stripe requests", async () => {
  const h = harness();
  await h.refreshPendingCommentaryPayments();
  assert.deepEqual(h.calls.synced, []);
});
