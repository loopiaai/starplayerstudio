// Shared by listening artifacts and the pilot scorecard. No AI/provider calls.
// An optional audio-timing-verification.json records an independently obtained
// whole-delivered-file measurement, not a model's approximate listening time.
export function audioTimingReport(reports, review = null, verification = null) {
  const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
  const finalVoice = reports.filter(r => r.stage === "voice").at(-1);
  return {
    version: 1,
    placedAudio: finalVoice?.placedAudioTiming ?? null,
    modelEstimate: {
      source: "multimodal-listening-estimate",
      goalTimingObservation: review?.goalTimingObservation ?? null,
      independentMeasurement: false,
    },
    independentWholeFile: verification?.source === "whole-file-word-timestamps"
      ? {
        source: "whole-file-word-timestamps",
        // Allowlist numeric evidence only: never copy media locations/transcripts.
        essentialCalls: (verification.essentialCalls ?? []).map(call => {
          const anchorSeconds = finite(call.anchorSeconds);
          const wordAtSeconds = finite(call.wordAtSeconds);
          return {
            segmentIndex: finite(call.segmentIndex),
            anchorSeconds, wordAtSeconds,
            offsetSeconds: anchorSeconds === null || wordAtSeconds === null
              ? null : Number((wordAtSeconds - anchorSeconds).toFixed(6)),
          };
        }),
      } : null,
  };
}
