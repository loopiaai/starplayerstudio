---
name: Private media storage constraints
description: Storage verification boundaries and a Replit storage-client compatibility constraint.
---

Treat local media files as disposable processing scratch space, never the durable source of truth. Storage setup alone is not launch approval: verify a real clip through generation and a physical-phone save separately.

**Why:** Internal testing originally used local files. A working synthetic storage round trip proves persistence and access control, but cannot prove provider rendering or native Photos behavior.

**How to apply:** Keep media private, preserve the disclosed seven-day retention, and do not equate server checks with an end-to-end launch sign-off.

Do not assume provisioning a bucket proves the storage client's authentication works. Verify real read, write and delete operations using workspace-managed authorization.

**Why:** Storage provisioning succeeded while the supplied SDK still failed credential/project discovery; signed transfers worked independently.

**How to apply:** Keep read capabilities server-side and save validated uploads separately from the still-writable staged object. Do not persist temporary access URLs as durable file references.

Only verified complete downloads may become reusable processing cache entries.

**Why:** A hard process stop bypasses cleanup handlers. Streaming directly to a reusable cache filename can leave incomplete bytes that subsequent retries mistake for a valid original.

**How to apply:** Download to a separate temporary file, check the expected source byte count, then atomically rename. Check the size of any pre-existing cache before reusing it.
