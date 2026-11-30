# Audio timing evidence for release reviews

The existing `Premium commentary` **voice** log now includes
`placedAudioTiming` (version 1) for every generation, before temporary audio is
removed. Filter by the journey's job ID and keep the final voice report, plus
earlier generations if investigating a retry. Do not copy media URLs or source
files into the evidence. No new analysis, transcription, delivery check or
provider call is introduced.

Each essential call records its script index and kind, anchor, whether it was
placed, final track start/duration, aligned first-word time and (for goals)
goal-word time. Offsets are **word time minus anchor**, in seconds; positive is
late, negative is early. Absolute times/durations retain their original precision;
offsets round to six decimals. Missing tracks/alignment are explicitly `null`,
not zero or a pass. Optional lines, names, scripts, paths and provider responses
are not included in this new evidence.

## Different sources answer different questions

- `synthesis-alignment-plus-placement`: existing voice alignment adjusted for
  final placement/tempo. This describes the audio tracks sent to the mixer,
  **not independent confirmation of the finished customer file**.
- `multimodal-listening-estimate`: Gemini's approximate goal timing observation,
  retained separately. Do not use it alone to retime audio or claim a defect.
- `whole-file-word-timestamps`: optional independently obtained word timestamps
  of the complete delivered file. These are supplied by the reviewer; this work
  does not run a new transcription stage or retain private media.

For example, a 16.6s model estimate and a 17.24s whole-file word measurement
against a 17.20s anchor are not interchangeable: the measured offset is +0.04s.
That measurement must not be presented as the production placement measurement.
Neither timing evidence nor a successful render is human creative approval.

## QA artifacts

`real-clip-listening.mjs --simple` retains full voice reports in
`simple-report.json` and a compact `audio-timing.json` after each voice report
(including failed attempts). `--review` adds the existing model observation.
The prompts, speech and crowd mix are unchanged.

For a full customer journey, save the relevant structured voice log records as
an array in `<run>/simple-report.json`. This uses the same reporting contract
without requiring the temporary audio to survive. Include the existing
`listening.json` if available. No private media belongs in these log exports.

If independently measured word timing is available, add
`<run>/audio-timing-verification.json`:

```json
{
  "source": "whole-file-word-timestamps",
  "essentialCalls": [
    { "segmentIndex": 0, "anchorSeconds": 17.20, "wordAtSeconds": 17.24 }
  ]
}
```

Use the script index from the final voice generation and measure the whole
delivered file, not disjoint chunks. No transcript or media location is needed.
The report keeps only numeric evidence from this file.

`node artifacts/api-server/test/pilot-report.mjs generated-artifacts/<batch>`
includes `audioTiming` in `pilot-scorecard.json`, with placement, model estimate
and independent measurement in separate fields. Missing evidence in old runs
stays `null`. The final voice generation is used, not a failed earlier attempt.
Rerunning this offline scorecard picks up newly supplied verification evidence.

Offline regression checks (no paid providers or private media):

```sh
node --test artifacts/api-server/test/audio-timing-report.test.mjs artifacts/api-server/test/simple-commentary.test.mjs
```
