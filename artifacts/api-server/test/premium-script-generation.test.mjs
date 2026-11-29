// Exercise the actual script orchestration with provider-boundary stubs.
// No credentials, network, synthesis or payment calls.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "premium-script-"));
after(() => {
  delete globalThis.__premiumScript;
  return rm(temp, { recursive: true, force: true });
});
await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/lib/commentaryAi.ts")],
  outfile: path.join(temp, "commentaryAi.mjs"), bundle: true, platform: "node", format: "esm",
  plugins: [{
    name: "offline-provider-boundaries",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/logger$/ },
        () => ({ path: "logger", namespace: "offline" }));
      builder.onResolve({ filter: /^(@workspace\/integrations-(anthropic|gemini)-ai|@replit\/connectors-sdk)$/ },
        args => ({ path: args.path, namespace: "offline" }));
      builder.onLoad({ filter: /.*/, namespace: "offline" }, args => ({
        contents: args.path === "logger"
          ? `export const logger = { info() {}, warn() {}, error() {} };`
          : args.path.includes("anthropic")
          ? `export const anthropic = { messages: { create: async (request) => {
              const state = globalThis.__premiumScript;
              state.calls.push(request);
              const next = state.replies.shift();
              if (next instanceof Error) throw next;
              if (!next) throw Object.assign(new Error("Unexpected provider call"), { status: 400 });
              return { content: [{ type: "text", text: JSON.stringify({ segments: next }) }] };
            } } };`
          : args.path.includes("gemini")
            ? `export const ai = { models: { generateContent: () => { throw new Error("Unexpected vision call"); } } };`
            : `export class ReplitConnectors { proxy() { throw new Error("Unexpected paid voice call"); } }`,
      }));
    },
  }],
});
const { generateCommentarySegments } = await import(pathToFileURL(path.join(temp, "commentaryAi.mjs")));
const line = (startSeconds, spokenText) => ({
  startSeconds, spokenText, targetDurationSeconds: 2, delivery: "flowing play-by-play",
});
const sparse = [line(0, "United!"), line(8, "Saved!")];
const dense = [
  line(0, "United work it out from the keeper."),
  line(3, "A through ball and Alex races forward!"),
  line(6, "Alex shoots, what a save!"),
  line(8, "Brilliant goalkeeping keeps that out!"),
];
const options = {
  durationSeconds: 10, voiceId: "SxQeHbQflWybAz4UUcEn", personality: "professional",
  focusMode: "player", playerName: "Alex", teamName: "United",
  playerRole: null, playerCue: null, focusNote: null,
  events: [
    { kind: "pass", timestampSeconds: 0, confidence: 0.95, description: "Keeper passes." },
    { kind: "pass", timestampSeconds: 3, confidence: 0.95, description: "Through ball." },
    { kind: "shot", timestampSeconds: 6, confidence: 0.95, description: "Shot." },
    { kind: "save", timestampSeconds: 8, confidence: 0.95, description: "Saved." },
  ],
};
const setup = replies => {
  globalThis.__premiumScript = { replies, calls: [] };
  return globalThis.__premiumScript;
};

test("a sparse draft gets exactly one editorial pass and uses the improved script", async () => {
  const state = setup([sparse, dense]);
  const result = await generateCommentarySegments(options);
  assert.equal(state.calls.length, 2);
  assert(result.some(segment => segment.spokenText.includes("through ball")));
  assert.match(state.calls[1].messages[0].content, /PACING REVISION/);
  assert(!result.some(segment => segment.delivery.startsWith("CONFIRMED_GOAL_CALL")),
    "a save must not become a goal because the performance is more excited");
});

test("a connected first draft needs no extra provider call", async () => {
  const state = setup([dense]);
  const result = await generateCommentarySegments(options);
  assert.equal(state.calls.length, 1);
  assert.equal(result.length, dense.length);
});

test("an unusable revision never replaces the valid first draft", async () => {
  const state = setup([sparse, []]);
  const result = await generateCommentarySegments(options);
  assert.equal(state.calls.length, 2);
  assert(result.some(segment => segment.spokenText === "Saved!"));
});

test("a wordier revision is rejected when it adds likely overflowing lines", async () => {
  const overfull = dense.map(segment => ({
    ...segment, spokenText: `${segment.spokenText} An extraordinary passage of attacking play unfolds here!`,
  }));
  const state = setup([sparse, overfull]);
  const result = await generateCommentarySegments(options);
  assert.equal(state.calls.length, 2);
  assert(result.some(segment => segment.spokenText === "Saved!"));
});

test("an unavailable editorial service retains a renderable personalised draft", async () => {
  const state = setup([sparse, Object.assign(new Error("Not available"), { status: 400 })]);
  const result = await generateCommentarySegments(options);
  assert.equal(state.calls.length, 2);
  assert(result.some(segment => segment.spokenText.includes("Alex")));
  assert(result.some(segment => segment.spokenText.includes("United")));
});
