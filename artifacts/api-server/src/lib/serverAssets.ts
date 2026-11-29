import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bundled audio beds used when mixing commentary into the final video.
 *
 * Never resolve these from process.cwd(): development starts the server from
 * artifacts/api-server, but the published app starts from the workspace root.
 * The bundled server lives in dist/, so the assets folder is a sibling of it.
 */
export const SERVER_AUDIO_ASSETS = {
  stadiumCrowdLoop: "audio/stadium-crowd-loop.mp3",
  crowdReaction: "audio/crowd-reaction.mp3",
} as const;

export type ServerAudioAsset = keyof typeof SERVER_AUDIO_ASSETS;

function candidateAssetDirs(): string[] {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env["MATCHDAY_ASSETS_DIR"],
    // dist/index.mjs -> artifacts/api-server/assets
    path.resolve(moduleDir, "..", "assets"),
    // src/lib/*.ts when run unbundled -> artifacts/api-server/assets
    path.resolve(moduleDir, "..", "..", "assets"),
    path.resolve(process.cwd(), "assets"),
    path.resolve(process.cwd(), "artifacts", "api-server", "assets"),
  ];
  return [...new Set(candidates.filter((dir): dir is string => Boolean(dir)))];
}

function isReadableFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile() && statSync(filePath).size > 0;
  } catch {
    return false;
  }
}

let resolvedDir: string | null = null;

function resolveAssetDir(): string {
  if (resolvedDir) return resolvedDir;
  const required = Object.values(SERVER_AUDIO_ASSETS);
  for (const dir of candidateAssetDirs()) {
    if (required.every((relative) => isReadableFile(path.join(dir, relative)))) {
      resolvedDir = dir;
      return dir;
    }
  }
  throw new Error("SERVER_AUDIO_ASSETS_MISSING");
}

export function serverAudioAssetPath(asset: ServerAudioAsset): string {
  return path.join(resolveAssetDir(), SERVER_AUDIO_ASSETS[asset]);
}

/** Startup check so a missing asset is caught before anyone pays. */
export function verifyServerAudioAssets(): { dir: string } {
  return { dir: resolveAssetDir() };
}

/**
 * Optional crowd reactions for premium commentary. Each falls back to an
 * existing bed when its file has not been generated yet, so a missing
 * optional sound never blocks a paid clip.
 * Generate them once with: node test/generate-crowd-sounds.mjs --live
 */
export const OPTIONAL_CROWD_SOUNDS = {
  swell: { file: "audio/crowd-swell.mp3", fallback: "stadiumCrowdLoop" },
  ooh: { file: "audio/crowd-ooh.mp3", fallback: "crowdReaction" },
  roar: { file: "audio/crowd-roar.mp3", fallback: "crowdReaction" },
  applause: { file: "audio/crowd-applause.mp3", fallback: "crowdReaction" },
} as const satisfies Record<string, { file: string; fallback: ServerAudioAsset }>;

export function crowdSoundPath(kind: keyof typeof OPTIONAL_CROWD_SOUNDS): string {
  const sound = OPTIONAL_CROWD_SOUNDS[kind];
  const candidate = path.join(resolveAssetDir(), sound.file);
  return isReadableFile(candidate) ? candidate : serverAudioAssetPath(sound.fallback);
}
