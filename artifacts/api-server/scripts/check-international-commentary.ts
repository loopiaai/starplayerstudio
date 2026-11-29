/**
 * Opt-in live script check. Uses the connected AI service but never creates a
 * user job, uploads footage or purchases a video render.
 */
import assert from "node:assert/strict";
import { generateCommentarySegments, shortenCommentarySegment } from "../src/lib/commentaryAi";
import { commentaryLanguages } from "../src/lib/commentaryLanguage";
import { mentionsName } from "../src/lib/commentaryPersonalisation";

for (const language of commentaryLanguages) {
  const segments = await generateCommentarySegments({
    language, durationSeconds: 20, personality: "epic", focusMode: "team",
    playerName: null, teamName: "Riverside FC", playerRole: null, playerCue: null, focusNote: null,
    events: [
      { kind: "pass", timestampSeconds: 3, confidence: .95, description: "A short pass reaches a teammate.", actorRole: "other", attributionConfidence: .95 },
      { kind: "tackle", timestampSeconds: 9, confidence: .95, description: "A defender wins the ball with a tackle.", actorRole: "other", attributionConfidence: .95 },
      { kind: "save", timestampSeconds: 15, confidence: .95, description: "A goalkeeper stops a shot and holds the ball.", actorRole: "other", attributionConfidence: .95 },
    ],
  });
  assert(segments.length);
  assert(segments.some(segment => mentionsName(segment.spokenText, "Riverside FC")));
  assert(segments.every(segment => segment.startSeconds >= 0 && segment.startSeconds < 20));
  const combined = segments.map(segment => segment.spokenText).join(" ");
  assert(!/\b(?:goal|go+l|golo)\s*[!！]/iu.test(combined), "Must not celebrate a goal in save/tackle footage");
  if (language === "ar") assert(/\p{Script=Arabic}/u.test(combined));
  const longest = [...segments].sort((a, b) => b.spokenText.length - a.spokenText.length)[0];
  const shortened = await shortenCommentarySegment({ text: longest.spokenText, language, personality: "epic", maxWords: 7 });
  assert(shortened.length);
  if (language === "ar") assert(/\p{Script=Arabic}/u.test(shortened));
  console.log(JSON.stringify({ language, segments: segments.map(segment => ({ at: segment.startSeconds, text: segment.spokenText })), shortened }));
}
