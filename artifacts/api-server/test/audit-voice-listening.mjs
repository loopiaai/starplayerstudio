/**
 * AI listening review of the neutral clips produced by audit-voice-timing.mjs.
 * Explicit --live uses the existing Gemini connection; outputs are review
 * evidence, never proof that every possible voice or video is error-free.
 */
import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
if (!process.argv.includes("--live")) throw new Error("Pass --live to authorize AI review usage.");
const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(root, "../../generated-artifacts/voice-timing-audit");
const bundleDir = path.join(root, ".data/voice-timing-audit");
await mkdir(bundleDir, { recursive: true });
const bundlePath = path.join(bundleDir, "listening-bundle.mjs");
await build({
  stdin: { contents: `export { ai } from '@workspace/integrations-gemini-ai';
export { batchProcess } from '@workspace/integrations-gemini-ai/batch';`, resolveDir: root },
  bundle: true, platform: "node", format: "esm", outfile: bundlePath,
  banner: { js: "import { createRequire as listeningRequire } from 'node:module'; const require = listeningRequire(import.meta.url);" },
});
const { ai, batchProcess } = await import(pathToFileURL(bundlePath));
const source = JSON.parse(await readFile(path.join(out, "results.json"), "utf8"));
const reportPath = path.join(out, "listening.json");
let results = [];
try { results = JSON.parse(await readFile(reportPath, "utf8")).results; } catch {}
const pending = source.results.filter(r => r.status === "passed" && !results.some(done => done.key === r.key));
await batchProcess(pending, async item => {
  const bytes = await readFile(path.join(out, item.key, "mixed.mp4"));
  if (bytes.length > 5 * 1024 * 1024) throw new Error("AUDIT_SAMPLE_TOO_LARGE");
  const response = await ai.models.generateContent({
    model: "gemini-3.8-flash",
    contents: [{ role: "user", parts: [
      { text: `Listen to the audio in this synthetic ten-second football-commentary sample. The plain background is intentional; do not assess its visuals. Transcribe exactly what you hear in the spoken language (${item.language}), including any names and goal call; do not infer unspoken words. Assess whether speech overlaps, ends abruptly mid-word, has severe distortion, or is unintelligible. Do not mistake an enthusiastic sustained goal cry, a regional accent, natural breaths, or the audible crowd for a defect. This is an automated review sample, not a claim of overall product quality. Return JSON only: {"transcript":"...", "speechOverlaps":false, "cutOffMidWord":false, "severeDistortion":false, "unintelligibleSpeech":false, "notes":"brief factual listening observations"}.` },
      { inlineData: { mimeType: "video/mp4", data: bytes.toString("base64") } },
    ] }],
    config: { responseMimeType: "application/json", maxOutputTokens: 8192 },
  });
  const observation = JSON.parse((response.text ?? "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  if (typeof observation.transcript !== "string" || ["speechOverlaps", "cutOffMidWord", "severeDistortion", "unintelligibleSpeech"].some(k => typeof observation[k] !== "boolean")) {
    throw new Error("INVALID_LISTENING_OBSERVATION");
  }
  const needsReview = observation.speechOverlaps || observation.cutOffMidWord || observation.severeDistortion || observation.unintelligibleSpeech;
  results.push({ key: item.key, voice: item.voice, language: item.language, needsReview, ...observation });
  await writeFile(reportPath, JSON.stringify({ updatedAt: new Date().toISOString(), scope: "AI observations, not a human listening sign-off", results }, null, 2));
  console.log(JSON.stringify({ voice: item.voice, language: item.language, needsReview, observation }));
  return item.key;
}, { concurrency: 2, retries: 2, minTimeout: 1000, maxTimeout: 8000 });
console.log(JSON.stringify({ reviewed: results.length, flagged: results.filter(r => r.needsReview).length }));
process.exit(0);
