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
  const timeline = reports.find(r => r.stage === "timeline")?.timeline;
  const drafts = reports.find(r => r.stage === "drafts");
  const goals = timeline?.goalIds?.length ?? 0;
  const spoken = result?.spoken ?? [];
  rows.push({
    clip: entry.name,
    focus: input?.subject?.focusMode ?? "?",
    voice: input?.voiceName ?? input?.voiceId ?? "?",
    delivered: Boolean(result),
    goalsInTimeline: goals,
    starMoment: timeline?.moments?.find(m => m.id === timeline.starMomentId)?.kind ?? "none",
    mustCallsSpoken: spoken.filter(s => s.mustCall).length,
    draftsPassedFirstTime: drafts ? `${drafts.passed}/${drafts.written}` : "?",
    rewrites: reports.filter(r => r.stage === "rewrite").length,
    linesLeftOut: result?.leftOut?.length ?? "?",
    listenCheck: result?.listeningCheck ? (result.listeningCheck.pass ? "pass" : result.listeningCheck.problems.join("; ")) : "?",
    nameSpoken: input?.subject?.playerName ? spoken.some(s => s.text.toLowerCase().includes(input.subject.playerName.toLowerCase())) : "n/a",
    aiListen_matchesPlay: review?.commentaryMatchesVisiblePlay ?? "?",
    aiListen_cutOff: review?.cutOffMidWord ?? "?",
    aiListen_crowdMasksVoice: review?.crowdMasksVoice ?? "?",
    humanScore: human?.score ?? "",
    transcript: review?.transcript ?? spoken.map(s => s.text).join(" / "),
  });
}
console.table(rows.map(({ transcript, ...row }) => row));
const delivered = rows.filter(r => r.delivered).length;
const scored = rows.filter(r => typeof r.humanScore === "number");
console.log(`\nDelivered ${delivered}/${rows.length}.` +
  (scored.length ? ` Blind listening average ${(scored.reduce((s, r) => s + r.humanScore, 0) / scored.length).toFixed(1)}/10 over ${scored.length} clips.` : " No human scores yet."));
await writeFile(path.join(base, "pilot-scorecard.json"), JSON.stringify(rows, null, 2));
console.log(`Saved ${path.join(base, "pilot-scorecard.json")}`);
