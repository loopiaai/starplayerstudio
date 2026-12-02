import { execFile } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type VideoMetadata = {
  durationSeconds: number;
  width: number;
  height: number;
  frameRate: number;
  hasAudio: boolean;
};

export async function probeVideo(filePath: string): Promise<VideoMetadata> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height,r_frame_rate",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 },
  );

  const data = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
    }>;
  };
  const video = data.streams?.find((stream) => stream.codec_type === "video");
  const durationSeconds = Number(data.format?.duration);
  const width = Number(video?.width);
  const height = Number(video?.height);
  const frameRate = parseFrameRate(video?.r_frame_rate);

  if (
    !Number.isFinite(durationSeconds) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw Object.assign(new Error("Could not read valid video metadata."), {
      code: "INVALID_VIDEO_METADATA",
    });
  }

  return {
    durationSeconds,
    width,
    height,
    frameRate,
    hasAudio: Boolean(data.streams?.some((stream) => stream.codec_type === "audio")),
  };
}

function parseFrameRate(value?: string): number {
  if (!value) return 25;
  const [numerator, denominator] = value.split("/").map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 25;
  }
  const result = numerator / denominator;
  return Number.isFinite(result) && result > 0 ? result : 25;
}

export async function extractFrames(
  videoPath: string,
  outputDir: string,
): Promise<Array<{ path: string; timestampSeconds: number }>> {
  await mkdir(outputDir, { recursive: true });
  await execFileAsync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      videoPath,
      "-vf",
      "fps=4,scale='min(960,iw)':-2",
      "-q:v",
      "6",
      "-frames:v",
      "120",
      path.join(outputDir, "frame-%05d.jpg"),
    ],
    { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 },
  );

  const names = (await readdir(outputDir))
    .filter((name) => /^frame-\d{5}\.jpg$/.test(name))
    .sort();

  if (names.length === 0) {
    throw new Error("No readable video frames were produced.");
  }

  return names.map((name) => {
    const frameNumber = Number(name.match(/\d+/)?.[0] ?? "1");
    return {
      path: path.join(outputDir, name),
      timestampSeconds: Math.max(0, (frameNumber - 1) / 4),
    };
  });
}

export async function probeAudioDuration(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { timeout: 20_000, maxBuffer: 1024 * 1024 },
  );
  const duration = Number(stdout.trim());
  return Number.isFinite(duration) ? duration : 0;
}

/** Speeds speech up without changing pitch (ffmpeg atempo). */
export async function changeAudioTempo(
  inputPath: string,
  outputPath: string,
  factor: number,
): Promise<void> {
  await execFileAsync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      inputPath,
      "-filter:a",
      `atempo=${factor.toFixed(4)}`,
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      outputPath,
    ],
    { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
  );
}

/** Stadium bed lift over the launch mix: a modest step up, voice stays on top. */
export const CROWD_BED_LIFT_DB = 2.5;
/**
 * The logo on the free first clip: top left, set in from the edges so social
 * apps' own labels don't cover it, sized to the shorter side of the frame (so
 * portrait and landscape both look right), slightly see-through. Sizes are
 * computed here from the frame as displayed (phone rotation included), so no
 * version-dependent scaling filter is involved.
 */
async function brandLogoFilter(videoPath: string, logoPath: string): Promise<string> {
  const frame = await displayedSize(videoPath);
  const logo = await displayedSize(logoPath);
  const unit = Math.min(frame.width, frame.height);
  const width = Math.max(2, Math.round(unit * 0.26 / 2) * 2);
  const height = Math.max(2, Math.round(width * logo.height / logo.width / 2) * 2);
  const x = Math.round(unit * 0.045);
  const y = Math.round(frame.height * 0.08);
  return `[2:v]scale=${width}:${height},format=rgba,colorchannelmixer=aa=0.9[logo];[0:v][logo]overlay=${x}:${y}:format=auto,format=yuv420p[v]`;
}

/** Width and height as shown (a phone video's rotation swaps them). */
async function displayedSize(filePath: string): Promise<{ width: number; height: number }> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation",
    "-of", "json", filePath,
  ], { timeout: 20_000, maxBuffer: 1024 * 1024 });
  const stream = (JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number; side_data_list?: Array<{ rotation?: number }> }> }).streams?.[0];
  const width = Number(stream?.width), height = Number(stream?.height);
  if (!(width > 0 && height > 0)) throw new Error("VIDEO_SIZE_UNKNOWN");
  const rotation = Math.abs(Number(stream?.side_data_list?.find(d => d.rotation !== undefined)?.rotation ?? 0)) % 180;
  return rotation === 90 ? { width: height, height: width } : { width, height };
}

/** Delivered programme loudness and limiter ceiling (social platforms). */
export const PROGRAMME_LUFS = -14;
export const LIMITER_CEILING_DB = -1.5;
/** Each commentary line is set to this loudness (EBU R128 meter) before mixing. */
const VOICE_TARGET_LUFS = -17;
const BED_TARGET_LUFS = -22;
const CUE_TARGET_LUFS = -18;
/**
 * Crowd reactions (the goal roar above all) make way firmly for the voice, so
 * essential words stay clear, and come back smoothly in the pauses.
 */
export const REACTION_DUCK = { threshold: 0.03, ratio: 8, attackMs: 5, releaseMs: 500 } as const;
/** Share of each reaction that never ducks: the roar stays audible under the goal call. */
export const REACTION_FLOOR = 0.3;

/** Integrated loudness (EBU R128, gated) of a file, or null when too short or silent to measure. */
export async function integratedLoudness(filePath: string, seconds?: number): Promise<number | null> {
  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath, ...(seconds ? ["-t", seconds.toFixed(3)] : []),
    "-vn", "-af", "ebur128", "-f", "null", "-",
  ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  const value = Number(stderr.slice(stderr.lastIndexOf("Summary:")).match(/I:\s*(-?[\d.]+) LUFS/)?.[1]);
  return Number.isFinite(value) && value > -70 ? value : null;
}

// Crowd files never change while the server runs: measure each once, over the
// part that is actually played (a roar is loudest at its start).
const assetLoudness = new Map<string, Promise<number | null>>();
const measuredAsset = (filePath: string, seconds?: number) => {
  const key = `${filePath}|${seconds?.toFixed(1) ?? "all"}`;
  if (!assetLoudness.has(key)) assetLoudness.set(key, integratedLoudness(filePath, seconds));
  return assetLoudness.get(key)!;
};

async function voiceGainDb(filePath: string): Promise<number> {
  const lufs = await integratedLoudness(filePath);
  if (lufs !== null) return Math.max(-12, Math.min(12, VOICE_TARGET_LUFS - lufs));
  // Too short for the loudness meter (under ~0.4 s): fall back to its mean level.
  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath, "-vn", "-af", "volumedetect", "-f", "null", "-",
  ], { timeout: 20_000, maxBuffer: 512 * 1024 });
  const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  if (!match) throw new Error("VOICE_LEVEL_MEASUREMENT_FAILED");
  return Math.max(-12, Math.min(12, -18 - Number(match[1])));
}

export type MixReport = {
  /** Loudness of the mix before the final gain (LUFS) and the gain applied (dB). */
  premixLufs: number | null;
  finalGainDb: number;
  limiterCeilingDb: number;
  /** Measured on the delivered file. */
  programmeLufs: number | null;
  truePeakDb: number | null;
};

/**
 * Commentary + stadium into the video. Every level is static: each voice line,
 * the bed and each crowd cue get a fixed gain from their measured loudness, and
 * the finished mix gets ONE linear gain to the programme loudness followed by a
 * safety limiter, so the size of the goal roar is never ironed out. The
 * source's own audio is never used.
 */
export async function mixNarrationIntoVideo({
  videoPath,
  audioTracks,
  outputPath,
  durationSeconds,
  ambiencePath,
  ambienceSteady = false,
  ambienceStartSeconds = 0,
  reactionTracks,
  crowdBedLiftDb = CROWD_BED_LIFT_DB,
  brandLogoPath,
  stem,
}: {
  videoPath: string;
  audioTracks: Array<{ path: string; startSeconds: number }>;
  outputPath: string;
  durationSeconds: number;
  ambiencePath: string;
  /** A steady bed (no built-in swells) takes a static gain; the old loop keeps its leveller. */
  ambienceSteady?: boolean;
  /** Where in the bed loop this clip starts, so clips don't all share the same stretch. */
  ambienceStartSeconds?: number;
  reactionTracks: Array<{
    path: string; startSeconds: number; gain?: number; durationSeconds?: number;
    /** Loudness this sound is set to before its gain (default -18 LUFS). */
    loudnessLufs?: number;
  }>;
  /** Stadium bed level relative to launch (dB). */
  crowdBedLiftDb?: number;
  /** The free first clip carries the Star Player Studio logo, top left; paid clips never do. */
  brandLogoPath?: string;
  /** Quality measurement only: render just the voice or just the crowd, unnormalised, audio only. */
  stem?: "voice" | "crowd";
}): Promise<MixReport | null> {
  if (audioTracks.length === 0) throw new Error("VOICE_NO_LINES_FIT");
  const voiceGainsDb = await Promise.all(audioTracks.map((track) => voiceGainDb(track.path)));
  const bedLufs = ambienceSteady ? await measuredAsset(ambiencePath) : null;
  const cueLufs = await Promise.all(reactionTracks.map((track) =>
    measuredAsset(track.path, Math.max(0.5, Math.min(track.durationSeconds ?? 3, durationSeconds - track.startSeconds)))));

  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  // The bed loops for as long as the clip needs, starting at a chosen point.
  args.push("-stream_loop", "-1", ...(ambienceStartSeconds > 0 ? ["-ss", ambienceStartSeconds.toFixed(3)] : []), "-i", ambiencePath);
  const ambienceInput = 0;
  const firstReactionInput = 1;
  for (const reaction of reactionTracks) args.push("-i", reaction.path);
  for (const track of audioTracks) args.push("-i", track.path);

  const filters: string[] = [];
  const firstVoiceInput = firstReactionInput + reactionTracks.length;
  const voiceLabels: string[] = [];
  audioTracks.forEach((track, index) => {
    const delayMs = Math.max(0, Math.round(track.startSeconds * 1000));
    const label = `voice${index}`;
    filters.push(
      `[${firstVoiceInput + index}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=${voiceGainsDb[index].toFixed(2)}dB,adelay=${delayMs}|${delayMs}[${label}]`,
    );
    voiceLabels.push(`[${label}]`);
  });
  filters.push(
    `${voiceLabels.join("")}amix=inputs=${voiceLabels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds},highpass=f=90,equalizer=f=3000:t=q:w=1:g=2,acompressor=threshold=0.12:ratio=2.2:attack=8:release=140:makeup=1.35,${reactionTracks.length ? "asplit=3[voice][voicekey][reactionkey]" : "asplit=2[voice][voicekey]"}`,
  );
  const bedLevel = ambienceSteady && bedLufs !== null
    ? `volume=${(BED_TARGET_LUFS - bedLufs).toFixed(2)}dB`
    // The original loop swings ~23 LU, so it keeps its leveller until replaced.
    : "loudnorm=I=-22:TP=-3:LRA=5";
  filters.push(
    `[${ambienceInput}:a]${bedLevel},aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds},asplit=2[crowdfloor][crowdkey]`,
  );
  filters.push(
    // With the lift, the lifted half ducks deeper so the crowd under the voice stays where it was.
    `[crowdkey][voicekey]sidechaincompress=threshold=${crowdBedLiftDb > 0 ? 0.03 : 0.12}:ratio=${crowdBedLiftDb > 0 ? 8 : 2}:attack=25:release=450[duckedcrowd]`,
  );
  // The lift goes on the half that makes way for the voice, and that half
  // makes a little more way: the stadium is bigger between lines, while the
  // crowd under the commentator stays about where it was at launch.
  const lifted = Math.max(0, 10 ** (crowdBedLiftDb / 20) - 0.5).toFixed(3);
  filters.push("[crowdfloor]volume=0.5[crowdbase]");
  filters.push(`[duckedcrowd]volume=${lifted}[crowdduck]`);

  const mixInputs = ["[crowdbase]", "[crowdduck]", "[voice]"];
  const reactionLabels: string[] = [];
  reactionTracks.forEach((track, index) => {
    const delayMs = Math.max(0, Math.round(track.startSeconds * 1000));
    const label = `reaction${index}`;
    const duration = Math.max(0.1, Math.min(track.durationSeconds ?? 3, durationSeconds - track.startSeconds));
    const fade = Math.min(0.5, duration / 3);
    const gain = Math.max(0, Math.min(track.gain ?? 0.58, 1));
    const levelDb = cueLufs[index] === null ? 0 : (track.loudnessLufs ?? CUE_TARGET_LUFS) - cueLufs[index]!;
    // Static gain (no per-cue leveller); renumbering after the delay keeps the
    // cue on its moment whatever the ffmpeg build does with timestamps.
    filters.push(
      `[${firstReactionInput + index}:a]atrim=duration=${duration},aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB,volume=${levelDb.toFixed(2)}dB,afade=t=in:d=${Math.min(0.06, duration / 4)},afade=t=out:st=${Math.max(0, duration - fade)}:d=${fade},volume=${gain},adelay=${delayMs}|${delayMs},asetpts=N/SR/TB[${label}]`,
    );
    reactionLabels.push(`[${label}]`);
  });
  if (reactionLabels.length) {
    filters.push(`${reactionLabels.join("")}amix=inputs=${reactionLabels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds},asplit=2[reactionfloorin][reactionduckin]`);
    // Part of every reaction always comes through, so the roar is heard ON the
    // goal, under the call; the rest makes way for the voice and comes back
    // smoothly in the pauses (no pumping between words).
    filters.push(`[reactionfloorin]volume=${REACTION_FLOOR}[reactionfloor]`);
    filters.push(`[reactionduckin][reactionkey]sidechaincompress=threshold=${REACTION_DUCK.threshold}:ratio=${REACTION_DUCK.ratio}:attack=${REACTION_DUCK.attackMs}:release=${REACTION_DUCK.releaseMs},volume=${(1 - REACTION_FLOOR).toFixed(2)}[duckedreactions]`);
    mixInputs.push("[reactionfloor]", "[duckedreactions]");
  }
  const muted = stem ? mixInputs.map(label => {
    const keep = stem === "voice" ? label === "[voice]" : label !== "[voice]";
    if (keep) return label;
    const out = `${label.slice(1, -1)}muted`;
    filters.push(`${label}volume=0[${out}]`);
    return `[${out}]`;
  }) : mixInputs;
  filters.push(`${muted.join("")}amix=inputs=${muted.length}:duration=longest:dropout_transition=0:normalize=0,aresample=48000[mixed]`);

  // Pass 1: the mix itself (audio only).
  const premix = stem ? outputPath : `${outputPath}.premix.wav`;
  args.push("-filter_complex", filters.join(";"), "-map", "[mixed]", "-t", String(durationSeconds), "-c:a", "pcm_f32le", premix);
  await execFileAsync("ffmpeg", args, { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  if (stem) return null;

  try {
    // Pass 2: one measured, linear gain to programme loudness, then a safety
    // limiter; video encoded once.
    const premixLufs = await integratedLoudness(premix);
    const finalGainDb = premixLufs === null ? 0 : Math.max(-20, Math.min(20, PROGRAMME_LUFS - premixLufs));
    const ceiling = (10 ** (LIMITER_CEILING_DB / 20)).toFixed(4);
    const audioChain = `[1:a]volume=${finalGainDb.toFixed(2)}dB,alimiter=limit=${ceiling}:attack=5:release=60:level=false,aresample=48000[a]`;
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", "-i", videoPath, "-i", premix,
      ...(brandLogoPath ? ["-i", brandLogoPath] : []),
      "-filter_complex", brandLogoPath ? `${audioChain};${await brandLogoFilter(videoPath, brandLogoPath)}` : audioChain,
      "-map", brandLogoPath ? "[v]" : "0:v:0", "-map", "[a]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-map_metadata", "-1", "-movflags", "+faststart",
      "-t", String(durationSeconds), outputPath,
    ], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    const delivered = await deliveredLoudness(outputPath);
    return { premixLufs, finalGainDb, limiterCeilingDb: LIMITER_CEILING_DB, ...delivered };
  } finally {
    await rm(premix, { force: true }).catch(() => undefined);
  }
}

async function deliveredLoudness(filePath: string): Promise<{ programmeLufs: number | null; truePeakDb: number | null }> {
  const { stderr } = await execFileAsync("ffmpeg", [
    "-hide_banner", "-nostats", "-i", filePath, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-",
  ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const programmeLufs = Number(summary.match(/I:\s*(-?[\d.]+) LUFS/)?.[1]);
  const truePeakDb = Number(summary.match(/Peak:\s*(-?[\d.]+) dBFS/)?.[1]);
  return {
    programmeLufs: Number.isFinite(programmeLufs) ? programmeLufs : null,
    truePeakDb: Number.isFinite(truePeakDb) ? truePeakDb : null,
  };
}

/** Peak level of an audio file in dB (volumedetect). Digital silence is about -91 dB. */
export async function measureMaxVolumeDb(filePath: string): Promise<number> {
  const { stderr } = await execFileAsync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", filePath, "-af", "volumedetect", "-f", "null", "-"],
    { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
  );
  const match = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  return match ? Number(match[1]) : -Infinity;
}
