---
name: Voice timing and Shotstack source delivery
description: Rules that keep the commentary pipeline from failing on line length or on Shotstack fetching the mixed video.
---

- A line's speaking window is the gap to the next line's start (or clip end), never the model's duration estimate. Over-long lines go through: speed-up (max 1.18×), then shorten, then drop. One bad line must never fail the job.
  **Why:** the model's estimate was routinely tighter than the real gap, which failed jobs that would have fit.
- Shotstack must get the mixed video through its Ingest API upload, not by fetching a URL from this app.
  **Why:** the dev Preview URL is private, so Shotstack received an HTML page instead of the video. A private deployment would fail the same way.
- Express sendFile 404s on paths under the hidden `.data/` folder unless `dotfiles: "allow"` is set.
