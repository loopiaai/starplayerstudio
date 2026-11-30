/**
 * Pilot scorecard across real clips. Each clip lives in its own run folder
 * under generated-artifacts/pilot/ and has been through:
 *   node test/real-clip-listening.mjs --live --out generated-artifacts/pilot/<clip> --prepare
 *   node test/real-clip-listening.mjs --live --out generated-artifacts/pilot/<clip> --simple
 *   node test/real-clip-listening.mjs --live --out generated-artifacts/pilot/<clip> --review
 * To compare writers on the same clips, run a second set of folders with
 * COMMENTARY_WRITER=gemini (e.g. generated-artifacts/pilot-gemini/<clip>).
 * Optional human blind-listening score: add listen-score.json {"score":1-10,"notes":"..."}.
 *
 *   node test/pilot-report.mjs generated-artifacts/pilot
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { audioTimingReport } from "./audio-timing-report.mjs";

const base = path.resolve(process.argv[2] ?? "generated-artifacts/pilot");
const read = file => readFile(file, "utf8").then(JSON.parse, () => null);
const rows = [];
for (const entry of await readdir(base, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dir = path.join(base, entry.name);
  const input = await read(path.join(dir, "input.json"));
  const reports = await read(path.join(dir, "simple-report.json")) ?? [];
  const result = await read(path.join(dir, "simple-result.json"));
  const review = await read(path.join(dir, "listening.json"));
  const human = await read(path.join(dir, "listen-score.json"));
  const timing = audioTimingReport(reports, review,
    await read(path.join(dir, "audio-timing-verification.json")));
  const timeline = reports.find(r => r.stage === "timeline")?.timeline;
  const voice = reports.filter(r => r.stage === "voice");
  const goals = timeline?.goalIds?.length ?? 0;
  const spoken = result?.spoken ?? [];
  rows.push({
    clip: entry.name,
    focus: input?.subject?.focusMode ?? "?",
    voice: input?.voiceName ?? input?.voiceId ?? "?",
    delivered: Boolean(result),
    goalsInTimeline: goals,
    starMoment: timeline?.moments?.find(m => m.id === timeline.starMomentId)?.kind ?? "none",
    voiceMethod: result?.voiceMethod ?? "?",
    planned: result?.plannedSpeech?.length ?? "?",
    audible: spoken.filter(s => s.maxVolumeDb > -45).length,
    silentPieces: spoken.filter(s => !(s.maxVolumeDb > -45)).length,
    quietestDb: spoken.length ? Math.min(...spoken.map(s => s.maxVolumeDb)).toFixed(1) : "-",
    essentialSpoken: spoken.filter(s => s.essential).length,
    goalWordAt: spoken.filter(s => s.goalWordAt !== null).map(s => s.goalWordAt?.toFixed(2)).join(" ") || "-",
    measuredGoalOffsetsSeconds: timing.placedAudio?.essentialCalls
      .filter(c => c.kind === "goal").map(c => c.goalWordOffsetSeconds) ?? null,
    audioTiming: timing,
    voiceGenerations: voice.length ? Math.max(...voice.map(v => v.generation ?? 1)) : "?",
    scriptRewrites: reports.filter(r => r.stage === "script-rewrite").length,
    linesLeftOut: result?.leftOut?.length ?? "?",
    finalCheck: result?.finalCheck ? (result.finalCheck.pass ? "pass" : result.finalCheck.problems.join("; ")) : "?",
    nameSpoken: input?.subject?.playerName ? spoken.some(s => s.text.toLowerCase().includes(input.subject.playerName.toLowerCase())) : "n/a",
    aiListen_matchesPlay: review?.commentaryMatchesVisiblePlay ?? "?",
    aiListen_cutOff: review?.cutOffMidWord ?? "?",
    aiListen_crowdMasksVoice: review?.crowdMasksVoice ?? "?",
    humanScore: human?.score ?? "",
    transcript: review?.transcript ?? spoken.map(s => s.text).join(" / "),
  });
}
console.table(rows.map(({ transcript, audioTiming, ...row }) => row));
const delivered = rows.filter(r => r.delivered).length;
const scored = rows.filter(r => typeof r.humanScore === "number");
console.log(`\nDelivered ${delivered}/${rows.length}.` +
  (scored.length ? ` Blind listening average ${(scored.reduce((s, r) => s + r.humanScore, 0) / scored.length).toFixed(1)}/10 over ${scored.length} clips.` : " No human scores yet."));
await writeFile(path.join(base, "pilot-scorecard.json"), JSON.stringify(rows, null, 2));
console.log(`Saved ${path.join(base, "pilot-scorecard.json")}`);
