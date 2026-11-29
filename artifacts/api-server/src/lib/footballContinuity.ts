import type { SportEvent } from "@workspace/db";

export type VideoFrame = { path: string; timestampSeconds: number };

export type PlayerAttributionReview = Pick<SportEvent,
  "actorRole" | "recipientRole" | "attributionConfidence" | "visualEvidence"> & { eventIndex: number };

/** Review identity across the play without rewriting actions or their timestamps. */
export function reconcilePlayerAttributions(
  events: SportEvent[],
  reviews: PlayerAttributionReview[],
): SportEvent[] {
  return events.map((event, eventIndex) => {
    const review = reviews.find(review => review.eventIndex === eventIndex);
    if (!review) return event;
    const evidenced = Boolean(review.visualEvidence?.trim());
    return {
      ...event,
      actorRole: evidenced ? review.actorRole ?? "unknown" : "unknown",
      recipientRole: evidenced ? review.recipientRole ?? "unknown" : "unknown",
      attributionConfidence: review.attributionConfidence ?? 0,
      visualEvidence: review.visualEvidence,
    };
  });
}

/** Overlap prevents a pass at a batch boundary losing its receiver. */
export function continuityWindows(frames: VideoFrame[]): VideoFrame[][] {
  const windows: VideoFrame[][] = [];
  for (let start = 0; start < frames.length; start += 12) {
    windows.push(frames.slice(start, start + 16));
    if (start + 16 >= frames.length) break;
  }
  return windows;
}

export function overviewFrames(frames: VideoFrame[]): VideoFrame[] {
  if (frames.length <= 24) return frames;
  return Array.from({ length: 24 }, (_, index) =>
    frames[Math.round(index * (frames.length - 1) / 23)],
  );
}

/** Event certainty and player-attribution certainty are separate checks. */
export function groundFootballEvents(
  events: SportEvent[],
  duration: number,
  focusMode: "team" | "player" = "player",
  minConfidence = 0.55,
): SportEvent[] {
  const result: SportEvent[] = [];
  for (const input of [...events].sort((a, b) => a.timestampSeconds - b.timestampSeconds)) {
    if (input.timestampSeconds < 0 || input.timestampSeconds >= duration || input.confidence < minConfidence) continue;
    const attributionConfidence = focusMode === "player"
      ? input.attributionConfidence ?? 0
      : 0;
    // Trust the frame-level event decision when it includes visual evidence.
    // A lower confidence score is useful context, not a global veto.
    const identified = focusMode === "player" && Boolean(input.visualEvidence?.trim());
    const event: SportEvent = {
      ...input,
      attributionConfidence,
      actorRole: focusMode === "player" && identified ? input.actorRole ?? "unknown" : "unknown",
      recipientRole: focusMode === "player" && identified ? input.recipientRole ?? "unknown" : "unknown",
    };
    const duplicate = result.findIndex(existing =>
      existing.kind === event.kind &&
      Math.abs(existing.timestampSeconds - event.timestampSeconds) < 0.65,
    );
    if (duplicate < 0) result.push(event);
    else if (event.confidence + attributionConfidence >
      result[duplicate].confidence + (result[duplicate].attributionConfidence ?? 0)) {
      result[duplicate] = event;
    }
  }
  return result.sort((a, b) => a.timestampSeconds - b.timestampSeconds).slice(0, 50);
}
