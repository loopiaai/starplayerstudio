---
name: Premium commentary expectations
description: User-defined launch quality, personalisation, voice selection and limits on claims about finished clips.
---

The user rated the earlier output roughly 6/10 and wants genuinely premium football-highlight production that a parent would pay about £2.99 per clip for. A successful render alone is not evidence of launch quality.

**Why:** The user explicitly rejected the stock ElevenLabs voices as storytelling rather than convincing football commentary, even after expressive synthesis was added.

**How to apply:** Validate performance with a representative football audition and user approval. Do not claim a voice is commentary-quality from its metadata alone, or promise a “10/10” result or mass adoption. Sound, event-led editing and personalisation all matter.

The voice selection should be mostly male, with no more than two female voices. The crowd should remain audible throughout the clip, and supplied player/club names must actually be spoken.

**Why:** These were explicit product requirements, not optional decoration.

**How to apply:** Curate rather than expose the entire provider catalogue. Preserve supplied names during line shortening and verify their presence in the final fitted script. A highlight introduction can use supplied names without attributing every unidentified player/action to that person.

The user explicitly approved the Nathaniel football-commentator audition as “really good” and wants to focus on British voices first.

**Why:** This is the first voice direction the user has positively approved after rejecting the generic narration-style voices.

**How to apply:** Use Nathaniel’s general broadcast energy as a quality reference for original, differentiated UK voice auditions. Do not clone or imitate an identifiable commentator without that person’s explicit permission and the necessary rights.

The user approved all twelve audition directions heard so far (Toby plus the three regional samples and nine role-based takes) as potential selectable voices.

**Why:** The user said they love all of them and wants them available in the updated app.

**How to apply:** Keep approved originals available as selectable options when account capacity permits; Toby is already saved. Check ElevenLabs custom voice slot capacity before saving the remaining designs.

Player and team names must be standard required inputs for every new clip and voice variation; they are not optional.

**Why:** The user explicitly said the supplied player details should always be standard.

**How to apply:** Require both names in the upload and regenerate forms and at the API boundary. For older clips without names, ask for both before allowing a new variation.

The entered player name identifies the featured performer of the main goal or skill, not necessarily the first player or the passer. Commentary must follow the actual pass, reception and subsequent action.

**Why:** The user approved the voice and background but found that the commentary missed a teammate passing to the named player. Voice quality is no longer the main problem; visual alignment is.

**How to apply:** Interpret the name as the user's designation of the main performer, not visual face recognition. Attribute actions only when that performer can be followed confidently; keep ambiguous actions unnamed rather than assigning every touch to the named player.

Specialist library voices and custom voice design have different account permissions/entitlements from stock TTS.

**Why:** Stock expressive TTS worked while library TTS returned paid-plan-required and voice design/addition returned missing voice_generation/voices_write permissions.

**How to apply:** Test the needed operation using the current connection; do not assume stock synthesis proves specialist access. These entitlements may change, so do not treat an old permission failure as permanent.
