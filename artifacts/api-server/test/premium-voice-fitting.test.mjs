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
  "@workspace/db": "export const commentaryJobsTable={}, commentaryUploadsTable={}, freeClipGrantsTable={}, pool={}, db={};",
  "drizzle-orm": noopExports(["and", "eq", "inArray", "lt"]),
  "./logger": "export const logger = { info() {}, warn() {}, error() {} };",
  "./commentaryPayments": noopExports(["queueVerifiedPaidCommentaryJobs", "refreshPendingCommentaryPayments", "refundCommentaryJob"]),
  "./commentaryMediaLifecycle": noopExports(["cleanupAbandonedGuestMedia", "cleanupExpiredMedia", "migrateLegacyMedia"]),
  "./commentaryStorage": noopExports(["ensureLocalPrivateSource", "deletePrivateObject", "privateObjectExists", "uploadLocalFileToPrivateStorage"]),
  "./shotstack": noopExports(["deleteShotstackSource", "downloadShotstackOutput", "renderWithShotstack", "uploadSourceToShotstack"]),
  "./footballAnalysis": "export const RELAXED_EVENT_CONFIDENCE=0.35;",
  "./simpleCommentary": noopExports(["crowdCuesFromTracks", "goalTimesFromEvents", "keyMomentTimesFromEvents", "listenToFinishedClip", "performCommentary", "rewriteForTiming", "seeClip", "simpleCommentaryEnabled", "writeCommentary"]),
  "./oneTakeVoice": noopExports(["renderOneTakeVoice"]),
  "./commentaryEngine": noopExports(["commentate", "recommentateToFit"]),
  "./premiumListen": noopExports(["premiumListenEnabled"]),
  "./commentaryAi": `
    ${noopExports(["analyzeFootballFrames", "generateCommentarySegments", "listAvailableVoices"])}
    export const generateSpeechWithTimestamps = async () => { throw new Error("one-take not stubbed"); };
    export const generateSpeech = async ({text}) => {
      const state = globalThis.__premiumFit;
      state.syntheses++;
      state.spoken?.push(text);
      return Buffer.from(JSON.stringify({ seconds: state.durationFor?.(text) ?? state.seconds, text }));
    };
    export const shortenCommentarySegment = async ({text}) => {
      const state = globalThis.__premiumFit;
      state.rewrites++;
      if (state.rewriteError) throw new Error("Rewrite unavailable");
      return state.rewrite?.(text) ?? text;
    };`,
  "./mediaTools": `
    import { readFile, writeFile } from "node:fs/promises";
    ${noopExports(["extractFrames", "measureMaxVolumeDb", "mixNarrationIntoVideo", "probeVideo"])}
    export const probeAudioDuration = async file => JSON.parse(await readFile(file, "utf8")).seconds;
    export const changeAudioTempo = async (input, output, factor) => {
      const data = JSON.parse(await readFile(input, "utf8"));
      globalThis.__premiumFit.tempos.push(factor);
      await writeFile(output, JSON.stringify({ ...data, seconds: data.seconds / factor }));
    };`,
};
await build({
  stdin: {
    contents: `export { fitLineToSlot, makeAudioTracks } from "./src/lib/commentaryPipeline";`,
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
const { fitLineToSlot, makeAudioTracks } = await import(pathToFileURL(path.join(temp, "fit.mjs")));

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

test("the reported 15-second sequence keeps named buildup and a connected goal celebration offline", async () => {
  const longGoal = "Goooooal! Goal, goal, goal for Alex! Bottom corner, United celebrate! Alex strolls back, hair tied up, and owns this moment! What a finish by United's number one story!";
  const state = {
    syntheses: 0, rewrites: 0, tempos: [], spoken: [],
    durationFor(text) {
      if (text === longGoal) return 16;
      if (text.startsWith("Goooooal!")) return 6.4;
      if (text.startsWith("United pushing")) return 3.082449;
      if (text === "Alex gets to it!") return 1.45;
      if (text.startsWith("Drives into")) return 2.4;
      if (text === "Keeper rushing!") return 1.227755;
      if (text === "Low shot, past her!") return 1.2;
      throw new Error(`Unexpected synthesis in offline fixture: ${text}`);
    },
    rewrite: text => text.startsWith("Drives into") ? "Keeper rushing!" : text,
  };
  globalThis.__premiumFit = state;
  const line = (startSeconds, spokenText, delivery = "connected play-by-play") =>
    ({ startSeconds, spokenText, delivery, targetDurationSeconds: 1 });
  const tracks = await makeAudioTracks({
    language: "en", jobId: "offline", workDir: await mkdtemp(path.join(temp, "sequence-")),
    segments: [
      line(0, "United pushing forward, and there's a ball through the middle!"),
      line(3.4, "Alex gets to it!"),
      line(4.4, "Drives into the box, keeper rushing out!"),
      line(5.8, "Low shot, past her!"),
      line(6.75, longGoal, "CONFIRMED_GOAL_CALL; explosive"),
    ],
    voiceId: "pPBsFdVmaF5YyUFXSyiK", personality: "epic", clipDuration: 15.022589,
    requiredNames: ["Alex", "United"], primaryPlayerName: "Alex", checkActive: async () => {},
  });
  assert.equal(tracks.length, 4, "Only the unperformably short optional shot call yields to the fixed goal.");
  assert(tracks.some(track => track.segment.spokenText === "Alex gets to it!" && track.startSeconds === 3.4));
  const carry = tracks.find(track => track.segment.spokenText === "Keeper rushing!");
  assert(carry.startSeconds >= 4.4 && carry.startSeconds <= 5.65);
  const goal = tracks.find(track => track.segment.delivery.startsWith("CONFIRMED_GOAL_CALL"));
  assert.equal(goal.startSeconds, 6.75);
  assert.match(goal.segment.spokenText, /Goal, goal, goal for Alex!/);
  assert.match(goal.segment.spokenText, /United celebrate!/);
  assert(!goal.segment.spokenText.includes("hair tied up"));
  assert(!state.spoken.includes("Goooooal! Alex. United"), "Do not start with the names-only fallback.");
  assert.equal(state.rewrites, 1, "Whole-phrase goal compaction needs no additional writing request.");
  let previousEnd = -0.15;
  for (const track of tracks) {
    const seconds = state.durationFor(track.segment.spokenText);
    assert(track.startSeconds >= previousEnd + 0.15 - 0.01);
    assert(track.startSeconds + seconds <= 15.022589 - 0.05);
    previousEnd = track.startSeconds + seconds;
  }
});
