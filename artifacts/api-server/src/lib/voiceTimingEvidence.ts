import type { CommentarySegment } from "@workspace/db";
import { mustCall, type OneTakeTrack } from "./oneTakeVoice";

const finite = (value: number | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const offset = (actual: number | null, anchor: number): number | null =>
  actual === null ? null : Number((actual - anchor).toFixed(6));

/**
 * Text-free evidence retained before temporary audio is deleted. These are
 * synthesis alignment + final placement measurements, NOT a transcription of
 * the mixed/rendered customer file or a model's listening-time estimate.
 */
export function placedAudioTimingEvidence(
  segments: CommentarySegment[], tracks: OneTakeTrack[] | null,
) {
  return {
    version: 1,
    source: "synthesis-alignment-plus-placement",
    independentlyVerifiedDeliveredAudio: false,
    essentialCalls: segments.flatMap((segment, segmentIndex) => {
      const call = mustCall(segment);
      if (!call) return [];
      const track = tracks?.find(t => t.segment.delivery === segment.delivery);
      const speechAtSeconds = finite(track?.speechAt);
      const goalWordAtSeconds = call.kind === "goal" ? finite(track?.goalWordAt) : null;
      return [{
        segmentIndex,
        // Never copy arbitrary delivery notes, names, paths, URLs or provider data.
        kind: ["goal", "save", "shot", "tackle", "dribble", "pass", "assist"].includes(call.kind)
          ? call.kind : "other",
        anchorSeconds: call.at,
        placed: Boolean(track),
        trackStartSeconds: finite(track?.startSeconds),
        durationSeconds: finite(track?.segment.targetDurationSeconds),
        speechAtSeconds,
        speechOffsetSeconds: offset(speechAtSeconds, call.at),
        goalWordAtSeconds,
        goalWordOffsetSeconds: offset(goalWordAtSeconds, call.at),
      }];
    }),
  };
}
