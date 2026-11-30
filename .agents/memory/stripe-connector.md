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

Do not assume development and production use isolated Stripe accounts merely because connections are labelled by environment.

**Why:** After the live Stripe account was connected, restarting the development server made managed-webhook discovery delete the published app's webhook as an orphan. Later, both sandbox and live connections were attached, but an unqualified proxy still created live checkouts in Preview. Environment separation in Clerk and PostgreSQL did not select or isolate Stripe automatically.

**How to apply:** Explicitly select the development sandbox connection when both modes are attached; production must ignore that development-only selection. Verify the actual price/session mode rather than trusting labels. Development must not replace the live account's managed webhook. Leave published-endpoint management to production, preserve authenticated reconciliation, and never submit test card payments until the actual checkout's mode is confirmed.

Check the installed Stripe SDK contract before treating a parameter from a newer API version as a typo.

**Why:** The current SDK accepts checkout parameters absent from older Stripe examples. Relying on historical names produced a false diagnosis during payment troubleshooting.

**How to apply:** Inspect the installed types and actual API response before renaming checkout fields or changing API versions.
