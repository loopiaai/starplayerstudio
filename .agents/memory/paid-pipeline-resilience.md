---
name: Paid pipeline resilience rules
description: Durable policy for provider calls, worker safety, football screening and degradation in the paid clip pipeline.
---
- Every provider call needs a deadline that covers reading and parsing the response body, plus retry for transient failures (including malformed model output). Never retry a non-idempotent request that can start a second paid job (e.g. a render POST).
  **Why:** one hung or bad provider reply must not stall the single worker or fail a paid clip.
- A worker may only write to the job attempt it claimed; a timed-out attempt is cancelled and fenced out, never left racing its successor.
  **Why:** stale workers and double retries could otherwise overwrite newer state.
- The "no football" decision belongs before payment; after payment, fall back to real (relaxed or pre-check) evidence, never invented events.
  **Why:** the user chose "check before payment"; charging then refusing a clip is unacceptable.
- Supplied names are mandatory: displace action calls to fit them, but fail (free retry) rather than deliver an anonymous paid clip. A goal call with no airtime at its real moment may be dropped, never moved earlier.
  **Why:** spoken names are a paid product requirement; an early goal call would be a false claim.
- Do not add request stitching to ElevenLabs `eleven_v3`: the connected provider's documented API notes explicitly say stitching is unavailable for that model, despite generic request schemas listing context fields.
  **Why:** Generic TTS schemas alone do not establish model-specific support. Voice continuity here must come from performance phrasing, timing and mixing unless a separately verified supported approach replaces V3.
- Production schema changes are applied by the Publish flow; keep new columns additive and nullable.
- The worker assumes one process (single Reserved VM). Same-job overlap is prevented by an in-process exclusion of timed-out attempts that are still winding down.
  **Why:** the reviewer approved on that basis. Running multiple instances or workers would need a shared lock and per-attempt scratch folders.
