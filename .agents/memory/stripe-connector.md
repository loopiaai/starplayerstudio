---
name: Stripe connector authentication
description: Why Stripe uses authenticated proxy access rather than retrieving a connected account's key.
---

Use the connected Stripe account through its authenticated connector proxy; do not assume a ready integration exposes a raw Stripe secret.

**Why:** This project's connected account successfully served Stripe API requests but did not expose the secret expected by the older Stripe setup template. Treating that as a missing connection incorrectly blocked checkout.

**How to apply:** Preserve proxy authentication when extending Stripe checkout or synchronization. Keep signature verification for payment webhooks; an authenticated API proxy does not replace verification of incoming notifications.

Payment delivery must not depend exclusively on webhook arrival.

**Why:** A real sandbox checkout completed successfully while its Stripe webhook remained pending for several minutes and the development app received no notification.

**How to apply:** Keep bounded server-authenticated checkout reconciliation as a backup. Apply the same ownership, clip, amount, currency, mode and paid-status checks to either confirmation path; never trust the return URL.
