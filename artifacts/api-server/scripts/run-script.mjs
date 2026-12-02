// Bundle a TypeScript script with esbuild (workspace packages included, npm
// packages left external) and run it: node scripts/run-script.mjs <script.ts> [args...]
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const [entry, ...args] = process.argv.slice(2);
if (!entry) throw new Error("Usage: node scripts/run-script.mjs <script.ts> [args...]");
const requireFromServer = createRequire(path.resolve("package.json"));
const outfile = path.resolve(".data/scripts", `${path.basename(entry, ".ts")}.mjs`);
await mkdir(path.dirname(outfile), { recursive: true });
await build({
  entryPoints: [entry], outfile, bundle: true, platform: "node", format: "esm", logLevel: "error",
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  plugins: [{ name: "externals", setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (a) => {
      if (a.path.startsWith("node:") || a.path.startsWith("@workspace/")) return a.path.startsWith("node:") ? { path: a.path, external: true } : undefined;
      try { requireFromServer.resolve(a.path); return { path: a.path, external: true }; } catch { return undefined; }
    });
  } }],
});
const result = spawnSync(process.execPath, [outfile, ...args], { stdio: "inherit" });
process.exit(result.status ?? 1);
