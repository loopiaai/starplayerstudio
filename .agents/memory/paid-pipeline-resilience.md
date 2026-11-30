---
name: Paid pipeline resilience rules
description: Locked delivery-first product policy, payment order, provider resilience and worker safety.
---
- Every provider call needs a deadline that covers reading and parsing the response body, plus retry for transient failures (including malformed model output). Never retry a non-idempotent request that can start a second paid job (e.g. a render POST).
  **Why:** one hung or bad provider reply must not stall the single worker or fail a paid clip.
- A worker may only write to the job attempt it claimed; a timed-out attempt is cancelled and fenced out, never left racing its successor.
  **Why:** stale workers and double retries could otherwise overwrite newer state.
- Product rule: customers get a video with commentary and crowd sound. Quality determines whether they buy again and share with friends. The existing live platform already explains the price and deliverable; do not add refund-policy copy or introduce that discussion.
  **Why:** the user repeatedly said the inexpensive product lives or dies on repeat use and sharing, not additional policy messaging.
  **How to apply:** Prioritize completing the paid video with speech and crowd. Report quality and delivery defects honestly; keep the current customer-facing pricing and deliverable explanation unchanged.
- Flow: Create commentary → Stripe → payment → AI watches the clip and generates commentary. No pre-payment AI scan and no paid-job clarification pauses.
  **Why:** the user locked this flow, superseding the earlier pre-payment screening decision.
  **How to apply:** Keep the existing dashboard and optional identifying fields; when identity is unresolved, use a general named dedication without implying a specific unverified action.
- Supplied names and verified goal calls are essential; use measured timing and rewriting to preserve them without announcing outcomes early or inventing attribution.
  **Why:** the user wants a complete spoken experience, not silence or missing decisive moments caused by fitting rules.
  **How to apply:** Assess what is actually audible in the completed video, not only script labels or render success.
- Do not add request stitching to ElevenLabs `eleven_v3`: the connected provider's documented API notes explicitly say stitching is unavailable for that model, despite generic request schemas listing context fields.
  **Why:** Generic TTS schemas alone do not establish model-specific support. Voice continuity here must come from performance phrasing, timing and mixing unless a separately verified supported approach replaces V3.
- Production schema changes are applied by the Publish flow; keep new columns additive and nullable.
- The worker assumes one process (single Reserved VM). Same-job overlap is prevented by an in-process exclusion of timed-out attempts that are still winding down.
  **Why:** the reviewer approved on that basis. Running multiple instances or workers would need a shared lock and per-attempt scratch folders.
