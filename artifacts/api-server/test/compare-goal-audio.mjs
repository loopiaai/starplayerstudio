// Manual, paid-service check. Not part of the automatic unit test suite.
import { build } from "esbuild";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../../..");
const out = path.join(root, "generated-artifacts/goal-performance-check");
const compiled = path.resolve(import.meta.dirname, "../.data/goal-audio-check");
await mkdir(out, { recursive: true });
await build({
  entryPoints: [
    path.resolve(import.meta.dirname, "../src/lib/broadcastAudio.ts"),
    path.resolve(import.meta.dirname, "../src/lib/goalPerformance.ts"),
    path.resolve(import.meta.dirname, "../src/lib/voiceCatalogue.ts"),
    path.join(root, "lib/integrations-gemini-ai/src/client.ts"),
  ],
  outdir: compiled, bundle: true, platform: "node", format: "esm", packages: "external",
});
const findCompiled = async name => {
  // esbuild preserves the common entrypoint root when entries span packages.
  const { readdir } = await import("node:fs/promises");
  const walk = async dir => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) { const found = await walk(file); if (found) return found; }
      else if (item.name === name + ".js") return file;
    }
  };
  return import(pathToFileURL(await walk(compiled)));
};
const { broadcastSpeechRequest } = await findCompiled("broadcastAudio");
const { ensureVerifiedGoalCalls } = await findCompiled("goalPerformance");
const { getCommentaryVoicePerformance } = await findCompiled("voiceCatalogue");
const { ai } = await findCompiled("client");
const connectors = new ReplitConnectors();
const voices = [
  ["diego-es", "SxQeHbQflWybAz4UUcEn", "es"],
  ["rafa-pt-BR", "pPBsFdVmaF5YyUFXSyiK", "pt-BR"],
  ["sami-ar", "68ZJvgd1Npt0M123CuRa", "ar"],
  ["daniel-en", "onwK4e9ZLuTAKqWW03F9", "en"],
  ["diego-en", "SxQeHbQflWybAz4UUcEn", "en"],
  ["rafa-en", "pPBsFdVmaF5YyUFXSyiK", "en"],
  ["sami-en", "68ZJvgd1Npt0M123CuRa", "en"],
];
const records = [];
const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7).split(",");
for (const [name, voiceId, language] of voices) {
  if (only && !only.includes(name)) continue;
  const [call] = ensureVerifiedGoalCalls({
    segments: [], events: [{ kind: "goal", confidence: 0.92, timestampSeconds: 17.25, description: "Ball crosses the line." }],
    durationSeconds: 20.94, language, voiceId,
  });
  const profile = getCommentaryVoicePerformance(voiceId);
  const body = broadcastSpeechRequest({
    text: call.spokenText, delivery: call.delivery, personality: "professional", language,
    goalCallStyle: profile.goalCallStyle, voiceSpeed: profile.speed,
  });
  const response = await connectors.proxy("elevenlabs",
    `/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const file = path.join(out, `${name}.mp3`);
  await writeFile(file, Buffer.from(await response.arrayBuffer()));
  const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file], { encoding: "utf8" }).trim());
  const record = { name, voiceId, language, text: call.spokenText, rawDurationSeconds: duration, file: path.relative(root, file) };
  records.push(record);
  console.log(JSON.stringify(record));
}
const parts = [{ text: `Listen to these ${records.length} short, original football goal-call auditions. They represent the same verified goal with Classic selected. For each, transcribe what is actually heard, state whether a clear goal cry is audible, whether it is sustained/excited versus traditional restrained, and any pronunciation or unnatural timing issue. Compare voice delivery, not only words; be critical. Do not assume settings guarantee excitement. Daniel should be more traditional, the other voices should sound excited. Return a short assessment per labelled clip, and note uncertainty. This is automated listening evidence, not a substitute for customer approval.` }];
for (const record of records) {
  parts.push({ text: record.name });
  parts.push({ inlineData: { mimeType: "audio/mpeg", data: (await readFile(path.join(root, record.file))).toString("base64") } });
}
const assessment = await ai.models.generateContent({
  model: "gemini-3.8-flash", contents: [{ role: "user", parts }],
});
const suffix = only ? "-followup" : "";
await writeFile(path.join(out, `results${suffix}.json`), JSON.stringify(records, null, 2));
await writeFile(path.join(out, `listening-review${suffix}.txt`), assessment.text ?? "No assessment returned.");
console.log(assessment.text);
