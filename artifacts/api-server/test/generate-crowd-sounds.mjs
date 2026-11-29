/**
 * One-time: create the premium crowd reactions with ElevenLabs Sound Effects
 * and save them into assets/audio/. Commit the files afterwards.
 * Until they exist, the app falls back to the current crowd sounds.
 *
 *   node test/generate-crowd-sounds.mjs --live
 *   node test/generate-crowd-sounds.mjs --live --force   (regenerate all)
 */
import { ReplitConnectors } from "@replit/connectors-sdk";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

if (!process.argv.includes("--live")) throw new Error("Explicit --live approval required (uses ElevenLabs credits).");
const force = process.argv.includes("--force");
const dir = path.resolve(import.meta.dirname, "../assets/audio");
const connectors = new ReplitConnectors();

const sounds = [
  ["crowd-swell.mp3", 4, "Large football stadium crowd rising in excitement as an attack builds towards goal, growing anticipation, no music, no announcer"],
  ["crowd-ooh.mp3", 2.5, "Large football stadium crowd gasping 'ooooh' at a near miss, the ball just past the post, no music, no announcer"],
  ["crowd-roar.mp3", 7, "Huge football stadium crowd erupting in an ecstatic roar as a goal is scored, wild cheering and celebration, no music, no announcer"],
  ["crowd-applause.mp3", 4, "Football stadium crowd applauding and cheering a great save, warm appreciative clapping, no music, no announcer"],
];

for (const [file, seconds, text] of sounds) {
  const target = path.join(dir, file);
  if (!force && await stat(target).then(s => s.size > 0, () => false)) {
    console.log(`skip ${file} (exists)`);
    continue;
  }
  const response = await connectors.proxy("elevenlabs", "/v1/sound-generation?output_format=mp3_44100_128", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, duration_seconds: seconds, prompt_influence: 0.6 }),
  });
  if (!response.ok) throw new Error(`ElevenLabs sound generation failed for ${file}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error(`Empty audio for ${file}`);
  await writeFile(target, bytes);
  console.log(`saved ${file} (${bytes.length} bytes)`);
}
console.log("Done. Listen to each file in assets/audio/, regenerate any you dislike with --force, then commit them.");
