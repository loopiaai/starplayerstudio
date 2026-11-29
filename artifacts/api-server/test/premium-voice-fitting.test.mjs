import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "premium-fit-"));
after(async () => {
  delete globalThis.__premiumFit;
  await rm(temp, { recursive: true, force: true });
});
const noopExports = names => names.map(name => `export const ${name} = () => {};`).join("\n");
const stubs = {
  "@workspace/db": "export const commentaryJobsTable={}, commentaryUploadsTable={}, pool={}, db={};",
  "drizzle-orm": noopExports(["and", "eq", "inArray", "lt"]),
  "./logger": "export const logger = { info() {}, warn() {}, error() {} };",
  "./commentaryPayments": noopExports(["queueVerifiedPaidCommentaryJobs", "refreshPendingCommentaryPayments"]),
  "./commentaryMediaLifecycle": noopExports(["cleanupExpiredMedia", "migrateLegacyMedia"]),
  "./commentaryStorage": noopExports(["ensureLocalPrivateSource", "deletePrivateObject", "privateObjectExists", "uploadLocalFileToPrivateStorage"]),
  "./shotstack": noopExports(["deleteShotstackSource", "downloadShotstackOutput", "renderWithShotstack", "uploadSourceToShotstack"]),
  "./footballAnalysis": "export const RELAXED_EVENT_CONFIDENCE=0.35;",
  "./commentaryAi": `
    ${noopExports(["analyzeFootballFrames", "generateCommentarySegments", "listAvailableVoices"])}
    export const generateSpeech = async ({text}) => {
      const state = globalThis.__premiumFit;
      state.syntheses++;
      return Buffer.from(JSON.stringify({ seconds: state.seconds, text }));
    };
    export const shortenCommentarySegment = async ({text}) => {
      const state = globalThis.__premiumFit;
      state.rewrites++;
      if (state.rewriteError) throw new Error("Rewrite unavailable");
      return text;
    };`,
  "./mediaTools": `
    import { readFile, writeFile } from "node:fs/promises";
    ${noopExports(["extractFrames", "mixNarrationIntoVideo", "probeVideo"])}
    export const probeAudioDuration = async file => JSON.parse(await readFile(file, "utf8")).seconds;
    export const changeAudioTempo = async (input, output, factor) => {
      const data = JSON.parse(await readFile(input, "utf8"));
      globalThis.__premiumFit.tempos.push(factor);
      await writeFile(output, JSON.stringify({ ...data, seconds: data.seconds / factor }));
    };`,
};
await build({
  stdin: {
    contents: `export { fitLineToSlot } from "./src/lib/commentaryPipeline";`,
    resolveDir: path.resolve(import.meta.dirname, ".."),
  },
  outfile: path.join(temp, "fit.mjs"), bundle: true, platform: "node", format: "esm",
  plugins: [{
    name: "offline-fit-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path) &&
        args.importer.endsWith("commentaryPipeline.ts")
        ? { path: args.path, namespace: "stub" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path] }));
    },
  }],
});
const { fitLineToSlot } = await import(pathToFileURL(path.join(temp, "fit.mjs")));

for (const fixture of [
  { title: "one-word action call", text: "Shoots!", seconds: 1.1, window: 1, protectedNames: [] },
  { title: "names-only line", text: "Alex.", seconds: 1.1, window: 1, protectedNames: ["Alex"] },
  { title: "unchanged rewrite", text: "Through the gap!", seconds: 3.3, window: 3, protectedNames: [] },
  { title: "failed rewrite", text: "Through the gap!", seconds: 3.3, window: 3, protectedNames: [], rewriteError: true },
  { title: "rich goal call", text: "Goal! Goal! Alex for United!", seconds: 3.3, window: 3,
    protectedNames: ["Alex", "United"], delivery: "CONFIRMED_GOAL_CALL" },
]) {
  test(`actual fitting ladder preserves the ${fixture.title} without extra synthesis`, async () => {
    const state = { seconds: fixture.seconds, rewriteError: fixture.rewriteError,
      syntheses: 0, rewrites: 0, tempos: [] };
    globalThis.__premiumFit = state;
    const result = await fitLineToSlot({
      language: "en", jobId: "offline", workDir: temp,
      slot: { index: fixture.title.replaceAll(" ", "-"), slotSeconds: fixture.window,
        segment: { spokenText: fixture.text, startSeconds: 0, targetDurationSeconds: fixture.window,
          delivery: fixture.delivery ?? "urgent play-by-play" } },
      voiceId: "offline", personality: "epic", protectedNames: fixture.protectedNames,
      checkActive: async () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.segment.spokenText, fixture.text);
    assert(result.value.duration <= fixture.window);
    assert.equal(state.syntheses, 1);
    assert(state.tempos[0] > 1.08 && state.tempos[0] <= 1.18);
    if (fixture.delivery) assert.equal(state.rewrites, 0);
  });
}
