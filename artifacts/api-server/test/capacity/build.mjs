import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const serverDir = path.resolve(here, "../..");
const adapter = path.join(here, "offline-state.mjs");
const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, "")));

export async function buildCapacityBundle(outfile) {
  return build({
    entryPoints: [path.join(here, "scenario.mjs")], outfile,
    bundle: true, platform: "node", format: "esm", metafile: true,
    packages: "bundle", logLevel: "error",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    plugins: [{
      name: "strict-offline-capacity-boundaries",
      setup(b) {
        const isolated = new Set([
          "commentaryPayments", "commentaryMediaLifecycle", "commentaryStorage",
          "commentaryAi", "shotstack", "logger", "servePrivateMedia", "requireAuth",
        ]);
        b.onResolve({ filter: /.*/ }, args => {
          if (args.path === "@workspace/db" || args.path === "drizzle-orm") return { path: adapter };
          if (isolated.has(path.basename(args.path))) return { path: adapter };
          if (args.path.startsWith("@workspace/integrations-")) return { path: args.path, namespace: "denied-provider" };
          if (args.path === "./simpleCommentary" && args.importer.endsWith("commentaryPipeline.ts"))
            return { path: "synthetic-commentary", namespace: "synthetic" };
          const name = args.path.replace(/^node:/, "");
          if (builtins.has(name)) return { path: args.path, external: true };
        });
        b.onLoad({ filter: /.*/, namespace: "denied-provider" }, () => ({
          contents: "const denied = () => { throw new Error('Real AI SDK forbidden in capacity test'); }; export const ai = new Proxy({}, {get: denied}), anthropic = new Proxy({}, {get: denied});",
        }));
        b.onLoad({ filter: /.*/, namespace: "synthetic" }, () => ({
          resolveDir: serverDir,
          contents: `
            import { provider, syntheticScript } from ${JSON.stringify(adapter)};
            import { capacityWatchableCopy } from "./src/lib/simpleCommentary.ts";
            import { reviewCopy } from "./src/lib/premiumListen.ts";
            export { performCommentary, crowdCuesFromTracks, goalTimesFromEvents, simpleCommentaryEnabled } from "./src/lib/simpleCommentary.ts";
            export async function seeClip(input) {
              await capacityWatchableCopy(input.videoPath, input.workDir);
              await provider("vision");
              return [{ timestampSeconds: 1, kind: "build_up", confidence: 0.99,
                description: "Synthetic capacity fixture" }];
            }
            export const writeCommentary = syntheticScript;
            export const rewriteForTiming = async () => { throw new Error("Synthetic fixture unexpectedly needed rewriting"); };
            export async function listenToFinishedClip(file, dir) {
              await reviewCopy(file, dir); await provider("final-listen");
              return { pass: true, problems: [], transcript: "synthetic" };
            }
          `,
        }));
        // Test-only visibility; files on disk and production exports stay unchanged.
        b.onLoad({ filter: /\/simpleCommentary\.ts$/ }, async args => ({
          contents: await readFile(args.path, "utf8") + "\nexport { watchableCopy as capacityWatchableCopy };",
          loader: "ts", resolveDir: path.dirname(args.path),
        }));
        b.onLoad({ filter: /\/commentaryPipeline\.ts$/ }, async args => ({
          contents: await readFile(args.path, "utf8") +
            "\nexport const capacityInFlight = () => inFlightAttempts.size;",
          loader: "ts", resolveDir: path.dirname(args.path),
        }));
      },
    }],
  });
}
