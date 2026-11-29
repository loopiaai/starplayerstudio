---
name: Production working directory differs from dev
description: Why bundled files must never be resolved from process.cwd() in the API server.
---
The published API server starts from the workspace root, while development starts from the API server's own folder. Any file path built from process.cwd() works in dev and breaks only in production.

**Why:** On 2026-11-29, a paid live clip failed at the voice stage because the crowd audio files were looked up under the workspace root. Dev clips had all succeeded, so testing did not catch it.

**How to apply:** This applies to files shipped with the code (e.g. crowd audio). The disposable `.data` scratch cache may stay cwd-relative because it is regenerated and swept; durable media lives in object storage. Resolve bundled files relative to the built module. Check required files at server startup, so a missing file stops the publish health check instead of failing after payment. Testing in development alone is not enough to verify file paths.
