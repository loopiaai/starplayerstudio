---
name: Phase 1 storage boundary
description: Why the commentary studio uses temporary local media storage and what must change before production.
---

Treat local media storage as an internal-testing fallback only. Do not describe the studio as production-ready or its files as durably stored until private persistent storage is configured.

**Why:** The user requested Phase 1 first. The Cloudflare R2 connection was dismissed, and provisioning the alternative object store failed, so the build continued without that integration.

**How to apply:** Keep media access restricted and disclose provider transfers and local retention. Before publishing for real users, replace the temporary storage with a configured private durable store and verify the complete upload-to-download flow.
