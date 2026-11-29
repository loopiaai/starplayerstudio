---
name: Private media storage constraints
description: Storage verification boundaries and a Replit storage-client compatibility constraint.
---

Treat local media files as disposable processing scratch space, never the durable source of truth. Storage setup alone is not launch approval: verify a real clip through generation and a physical-phone save separately.

**Why:** Internal testing originally used local files. A working synthetic storage round trip proves persistence and access control, but cannot prove provider rendering or native Photos behavior.

**How to apply:** Keep media private and do not equate server checks with an end-to-end launch sign-off.

The user accepts the existing automatic cleanup behavior and expects people to download or share finished clips promptly; do not describe the retention duration in the simple upload-panel copy.

**Why:** The user confirmed automatic cleanup is fine because users are expected to download finished clips right away, and asked not to show the retention duration in the UI.

**How to apply:** Leave backend cleanup unchanged. Keep the upload-panel disclosure short, do not imply clips are retained forever, and avoid showing the automatic retention duration there.

Use always-on hosting for the current background video worker.

**Why:** Video creation must continue after a parent closes the page. The user approved the ongoing hosting cost rather than relying on incoming requests to keep processing alive.

**How to apply:** Keep Reserved VM hosting unless processing is moved to an independent durable job runner. Changing back to request-driven hosting requires checking that unfinished videos still progress without an active browser.

Do not assume provisioning a bucket proves the storage client's authentication or default-bucket discovery works. Prefer the explicitly configured bucket over a failed default lookup.

**Why:** Storage provisioning succeeded while an earlier SDK configuration failed credential/project discovery. Later, SDK maintenance operations worked with an explicit bucket, while default-bucket discovery returned an empty bucket name. Signed transfers worked independently.

**How to apply:** Keep read capabilities server-side and save validated uploads separately from the still-writable staged object. Do not persist temporary access URLs as durable file references.

Clean up test media through the application lifecycle before removing its database references.

**Why:** Direct database deletion by a browser test lost the randomized paths for staged and canonical test objects, requiring a separate storage inventory and exact-byte comparison to identify them safely.

**How to apply:** Delete cloud objects while their paths and ownership are still recorded, then remove fixture rows. Never guess paths or delete by age alone.

Only verified complete downloads may become reusable processing cache entries.

**Why:** A hard process stop bypasses cleanup handlers. Streaming directly to a reusable cache filename can leave incomplete bytes that subsequent retries mistake for a valid original.

**How to apply:** Download to a separate temporary file, check the expected source byte count, then atomically rename. Check the size of any pre-existing cache before reusing it.
