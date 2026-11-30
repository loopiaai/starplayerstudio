---
name: Voice timing and Shotstack source delivery
description: Rules that keep the commentary pipeline from failing on line length or on Shotstack fetching the mixed video.
---

- Treat action timestamps as earliest speaking times, not rigid per-touch speech deadlines. Adjacent optional phrases may share airtime through measured, bounded reaction lag; verified goals remain fixed anchors. Never rely on the model's duration estimate or announce an outcome early.
  **Why:** a real-clip test correctly understood the football, yet rigid micro-slots removed useful named buildup. Natural commentary needs connected phrasing rather than a separate tiny slot for every action.
  **How to apply:** Prefer natural-speed speech, measured reflow and concise rewriting before final tempo recovery or dropping an optional line. Keep non-overlap, clip-end and goal-timing checks.
- Shorten incidental goal description before the defining celebration. Keep sustained or repeated cries and complete contextual name clauses; a disconnected cry/player/club list is an emergency fallback, not evidence of premium performance.
  **Why:** a real rendered clip passed name-presence and timing checks while aggressive goal shortening removed its dramatic payoff.
  **How to apply:** Test the actual fitting ladder against over-written celebrations, not only whether an untouched short goal fixture can fit.
- Supplied names and verified goal calls are essential, not expendable filler. If an initial slot fails, use measured free airtime and displace optional calls before giving up; never shift a goal earlier or invent a named action.
  **Why:** a voice with a longer expressive delivery lost the only player-name introduction despite ample silence later in the same clip.
  **How to apply:** Use actual audio durations for final placement, preserve pronunciation and natural speed, and verify name coverage, goal timing and non-overlap before rendering. Do not interpret passing fixtures as a guarantee for every possible input or provider request.
- Treat multimodal reviewers' estimated word timestamps as approximate, not a reason to retime production audio without corroboration.
  **Why:** An auxiliary video review reported an early goal call; independent word-timestamp transcription of the complete delivered audio instead matched its planned anchor. Disjoint review chunks also created a false cut-off at the chunk boundary.
  **How to apply:** Reconcile timing flags against measured word alignment or timestamped transcription of the actual delivered file. Keep artificial chunk boundaries out of defect claims. Endpoint permissions differ: a forced-alignment denial does not establish that ordinary transcription or TTS is unavailable.
- Shotstack must get the mixed video through its Ingest API upload, not by fetching a URL from this app.
  **Why:** the dev Preview URL is private, so Shotstack received an HTML page instead of the video. A private deployment would fail the same way.
- Commentary must sound like live broadcast (user found narration voices "flat, storytelling"): ElevenLabs `eleven_v3` with audio tags, energetic/sport voices ranked first, stadium ambience ducked under speech.
  **Why:** user feedback on the first finished clip; don't regress to multilingual_v2 or remove the crowd bed.
- Crowd reaction stings fire only on exact verified event kinds (shot, save, goal, overhead kick) with high confidence — never from description text.
  **Why:** avoids fake "goal" roars over non-goals.
- Mute the uploaded video's original audio in the delivered render; keep the AI commentary, continuous generated stadium bed and timed crowd reactions.
  **Why:** the user confirmed that irrelevant on-location chatter and shouting distract from the paid commentary-and-crowd experience.
  **How to apply:** Remove only the source audio from the output mix. Keep the uploaded source/video available for analysis and picture; do not remove the designed commentary or crowd soundtrack.
- Express sendFile 404s on paths under the hidden `.data/` folder unless `dotfiles: "allow"` is set.
