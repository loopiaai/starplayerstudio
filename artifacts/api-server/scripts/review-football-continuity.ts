import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { analyzeFootballFrames } from "../src/lib/footballAnalysis";
import { generateCommentarySegments } from "../src/lib/commentaryAi";
import { extractFrames, probeVideo } from "../src/lib/mediaTools";

// Bundle with esbuild and run from the API artifact directory.
// Does not modify jobs or buy a render.
const [sourcePath, playerName, teamName, outputDir] = process.argv.slice(2);
if (!sourcePath || !playerName || !teamName || !outputDir) {
  throw new Error("Usage: review-football-continuity.ts <source> <player> <team> <output-directory>");
}
await mkdir(outputDir, { recursive: true });
const metadata = await probeVideo(sourcePath);
let overview: unknown;
const previous = process.argv.includes("--reuse-analysis")
  ? JSON.parse(await readFile(path.join(outputDir, "review.json"), "utf8"))
  : null;
const frames = previous ? [] : await extractFrames(sourcePath, path.join(outputDir, "frames"));
const events = previous?.events ?? await analyzeFootballFrames(frames, metadata.durationSeconds, () => {}, { playerName, teamName }, result => { overview = result; });
const segments = await generateCommentarySegments({
  events, durationSeconds: metadata.durationSeconds, personality: "epic", playerName, teamName,
});
await writeFile(path.join(outputDir, "review.json"), JSON.stringify({ overview: overview ?? previous?.overview, events, segments }, null, 2));
process.stdout.write(`Saved ${events.length} events and ${segments.length} commentary lines to ${outputDir}/review.json\n`);
