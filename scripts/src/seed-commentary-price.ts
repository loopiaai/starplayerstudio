import { getUncachableStripeClient } from "./stripeClient";

const PRODUCT_KEY = "commentary_clip";
const PRICE_LOOKUP_KEY = "star_player_commentary_249_gbp";
const PRODUCT_NAME = "Star Player Studio Commentary";

async function seedCommentaryPrice(): Promise<void> {
  const stripe = await getUncachableStripeClient();
  const productSearch = await stripe.products.search({
    query: `metadata['star_player_key']:'${PRODUCT_KEY}' AND active:'true'`,
    limit: 100,
  });
  const product =
    productSearch.data[0] ??
    (await stripe.products.create(
      {
        name: PRODUCT_NAME,
        description: "One AI-generated football commentary video for one uploaded clip.",
        metadata: { star_player_key: PRODUCT_KEY },
      },
      { idempotencyKey: "star-player-commentary-product-v1" },
    ));

  const existingByLookupKey = await stripe.prices.list({
    lookup_keys: [PRICE_LOOKUP_KEY],
    active: true,
    limit: 100,
  });
  let price = existingByLookupKey.data.find(
    (candidate) =>
      candidate.product === product.id &&
      candidate.unit_amount === 249 &&
      candidate.currency === "gbp" &&
      candidate.recurring === null,
  );

  if (!price) {
    const existingProductPrices = await stripe.prices.list({
      product: product.id,
      active: true,
      limit: 100,
    });
    const matchingPrice = existingProductPrices.data.find(
      (candidate) =>
        candidate.unit_amount === 249 &&
        candidate.currency === "gbp" &&
        candidate.recurring === null,
    );
    price = matchingPrice
      ? await stripe.prices.update(
          matchingPrice.id,
          { lookup_key: PRICE_LOOKUP_KEY },
          { idempotencyKey: "star-player-commentary-price-lookup-v1" },
        )
      : await stripe.prices.create(
          {
            product: product.id,
            unit_amount: 249,
            currency: "gbp",
            lookup_key: PRICE_LOOKUP_KEY,
            metadata: { star_player_key: "commentary_clip_249_gbp" },
          },
          { idempotencyKey: "star-player-commentary-price-gbp-249-v1" },
        );
  }

  if (
    !price.active ||
    price.product !== product.id ||
    price.unit_amount !== 249 ||
    price.currency !== "gbp" ||
    price.recurring !== null
  ) {
    throw new Error("The Star Player commentary price does not match £2.49 GBP.");
  }

  process.stdout.write(
    `Stripe price ready: ${product.id} / ${price.id} (GBP 249, one-time)\n`,
  );
}

seedCommentaryPrice().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown error";
  process.stderr.write(`Could not set up Stripe commentary price: ${message}\n`);
  process.exitCode = 1;
});
