/**
 * One-time: create the premium crowd reactions with ElevenLabs Sound Effects
 * and save them into assets/audio/. Commit the files afterwards.
 * Until they exist, the app falls back to the current crowd sounds.
 *
 *   node test/generate-crowd-sounds.mjs --live
 *   node test/generate-crowd-sounds.mjs --live --force   (regenerate all)
 *
 * Also makes the steady stadium bed (stadium-bed.mp3, 60 s, seamless loop) and
 * four sustained goal roars (goal-roar-1..4.mp3). Each take is measured and
 * rejected (up to 3 tries) unless it passes:
 *   bed:  loudness range <= 6 LU (no built-in swells or roars)
 *   roar: loud (within 6 LU of its peak) for at least 4.5 of its first 6 seconds
 *         (through the goal call and the pause after it; a natural settle after
 *         that is realistic)
 */
import { ReplitConnectors } from "@replit/connectors-sdk";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const ff = (args) => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 16 * 1024 * 1024 });
async function installGeneratedFile(source, target) {
  await copyFile(source, target);
  await rm(source, { force: true });
}
async function durationSeconds(file) {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim());
}
async function momentary(file) {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128", "-f", "null", "-"], { maxBuffer: 32 * 1024 * 1024 });
  const points = [...stderr.matchAll(/t: *([0-9.]+) +TARGET:-23 LUFS +M: *(-?[0-9.]+)/g)].map(m => [Number(m[1]), Number(m[2])]);
  const lra = Number(stderr.slice(stderr.lastIndexOf("Summary:")).match(/LRA:\s*(-?[\d.]+)/)?.[1]);
  return { points, lra };
}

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
async function generate(text, seconds, out) {
  const response = await connectors.proxy("elevenlabs", "/v1/sound-generation?output_format=mp3_44100_192", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, duration_seconds: seconds, prompt_influence: 0.6 }),
  });
  if (!response.ok) throw new Error(`ElevenLabs sound generation failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Empty audio");
  await writeFile(out, bytes);
}
const tmp = await mkdtemp(path.join(os.tmpdir(), "crowd-"));
const exists = async (file) => stat(path.join(dir, file)).then(s => s.size > 0, () => false);

// The stadium bed: three 23 s takes, crossfaded into a 60+ s seamless loop.
const BED = "Steady ambient murmur of a big football stadium crowd during open play, constant level, distant chanting and chatter, no cheering, no roar, no whistle, no music, no announcer";
if (force || !(await exists("stadium-bed.mp3"))) {
  let saved = false;
  for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
    const parts = [];
    for (let i = 0; i < 3; i++) { const f = path.join(tmp, `bed-${attempt}-${i}.mp3`); await generate(BED, 23, f); parts.push(f); }
    const joined = path.join(tmp, `bed-${attempt}.wav`);
    // Join with 2 s crossfades, then fold the tail over the head so the loop point is seamless.
    await ff([...parts.flatMap(p => ["-i", p]), "-filter_complex",
      "[0][1]acrossfade=d=2[a];[a][2]acrossfade=d=2,loudnorm=I=-23:TP=-6:LRA=4", "-ar", "48000", joined]);
    const looped = path.join(tmp, `bed-${attempt}-loop.mp3`);
    await ff(["-i", joined, "-i", joined, "-filter_complex",
      "[0:a]atrim=start=3,asetpts=PTS-STARTPTS[body];[1:a]atrim=end=3,asetpts=PTS-STARTPTS[head];[body][head]acrossfade=d=3[loop]",
      "-map", "[loop]", "-c:a", "libmp3lame", "-b:a", "256k", looped]);
    const { lra } = await momentary(looped);
    const seconds = await durationSeconds(looped);
    console.log(`bed attempt ${attempt}: ${seconds.toFixed(2)} s, loudness range ${lra} LU`);
    if (Number.isFinite(lra) && lra <= 6 && seconds >= 60) {
      await installGeneratedFile(looped, path.join(dir, "stadium-bed.mp3"));
      saved = true;
    }
  }
  if (!saved) console.log("stadium-bed.mp3 NOT saved: no take was steady enough (the app keeps using the old loop).");
}

// Sustained goal roars.
const ROAR = "Huge football stadium crowd erupting the instant a goal is scored into one continuous wall of ecstatic roaring and cheering at full volume for the entire clip, constant intensity, no dip, no fade, no music, no announcer";
for (let n = 1; n <= 4; n++) {
  const file = `goal-roar-${n}.mp3`;
  if (!force && await exists(file)) { console.log(`skip ${file} (exists)`); continue; }
  let saved = false;
  for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
    const take = path.join(tmp, `roar-${n}-${attempt}.mp3`);
    await generate(ROAR, 9, take);
    const { points } = await momentary(take);
    const peak = Math.max(...points.map(([, m]) => m));
    const loudSeconds = points.filter(([t, m]) => t <= 6 && m >= peak - 6).length * 0.1;
    console.log(`${file} attempt ${attempt}: loud for ${loudSeconds.toFixed(1)} s of the first 6 s`);
    if (loudSeconds >= 4.5) { await installGeneratedFile(take, path.join(dir, file)); saved = true; }
  }
  if (!saved) console.log(`${file} NOT saved: no take sustained the roar.`);
}
await rm(tmp, { recursive: true, force: true });

console.log("Done. Listen to each file in assets/audio/, regenerate any you dislike with --force, then commit them.");
