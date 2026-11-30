import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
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

export async function mixNarrationIntoVideo({
  videoPath,
  audioTracks,
  outputPath,
  durationSeconds,
  hasAudio,
  ambiencePath,
  reactionTracks,
}: {
  videoPath: string;
  audioTracks: Array<{ path: string; startSeconds: number }>;
  outputPath: string;
  durationSeconds: number;
  hasAudio: boolean;
  ambiencePath: string;
  reactionTracks: Array<{ path: string; startSeconds: number; gain?: number; durationSeconds?: number }>;
}): Promise<void> {
  if (audioTracks.length === 0) throw new Error("VOICE_NO_LINES_FIT");
  // Measure short takes before mixing, then apply a static gain. Running a
  // look-ahead loudnorm independently on short delayed branches can lose
  // speech in a multi-input graph. Keep final programme loudnorm downstream.
  const voiceGainsDb: number[] = [];
  for (const track of audioTracks) {
    const { stderr } = await execFileAsync("ffmpeg", [
      "-hide_banner", "-nostats", "-i", track.path, "-vn",
      "-af", "volumedetect", "-f", "null", "-",
    ], { timeout: 20_000, maxBuffer: 512 * 1024 });
    const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    if (!match) throw new Error("VOICE_LEVEL_MEASUREMENT_FAILED");
    voiceGainsDb.push(Math.max(-12, Math.min(12, -18 - Number(match[1]))));
  }
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", videoPath];
  if (!hasAudio) {
    args.push(
      "-f",
      "lavfi",
      "-t",
      String(durationSeconds),
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=44100",
    );
  }

  const firstVoiceInput = hasAudio ? 1 : 2;
  const ambienceInput = firstVoiceInput;
  args.push("-stream_loop", "-1", "-i", ambiencePath);
  const firstReactionInput = ambienceInput + 1;
  for (const reaction of reactionTracks) {
    // A short source roar may need to sustain through a longer celebration.
    // Each cue is explicitly trimmed/faded below, so looping cannot outlive it.
    args.push("-stream_loop", "-1", "-i", reaction.path);
  }
  for (const track of audioTracks) {
    args.push("-i", track.path);
  }

  const filters: string[] = [];
  if (hasAudio) {
    filters.push(`[0:a]volume=0.28,apad=whole_dur=${durationSeconds}[original]`);
  } else {
    filters.push("[1:a]anull[original]");
  }

  const firstVoiceInputAfterReactions = firstReactionInput + reactionTracks.length;
  const voiceLabels: string[] = [];
  audioTracks.forEach((track, index) => {
    const inputIndex = firstVoiceInputAfterReactions + index;
    const delayMs = Math.max(0, Math.round(track.startSeconds * 1000));
    const label = `voice${index}`;
    filters.push(
      `[${inputIndex}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=${voiceGainsDb[index].toFixed(2)}dB,adelay=${delayMs}|${delayMs}[${label}]`,
    );
    voiceLabels.push(`[${label}]`);
  });

  filters.push(
    `${voiceLabels.join("")}amix=inputs=${voiceLabels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds},highpass=f=90,equalizer=f=3000:t=q:w=1:g=2,acompressor=threshold=0.12:ratio=2.2:attack=8:release=140:makeup=1.35,${reactionTracks.length ? "asplit=3[voice][voicekey][reactionkey]" : "asplit=2[voice][voicekey]"}`,
  );
  filters.push(
    `[${ambienceInput}:a]loudnorm=I=-22:TP=-3:LRA=5,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds},asplit=2[crowdfloor][crowdkey]`,
  );
  filters.push(
    "[crowdkey][voicekey]sidechaincompress=threshold=0.12:ratio=2:attack=25:release=450[duckedcrowd]",
  );
  // Half the bed bypasses ducking, so continuous commentary cannot make
  // the stadium disappear. The other half makes space for the voice.
  filters.push("[crowdfloor]volume=0.5[crowdbase]");
  filters.push("[duckedcrowd]volume=0.5[crowdduck]");

  const mixInputs = ["[original]", "[crowdbase]", "[crowdduck]", "[voice]"];
  const reactionLabels: string[] = [];
  reactionTracks.forEach((track, index) => {
    const inputIndex = firstReactionInput + index;
    const delayMs = Math.max(0, Math.round(track.startSeconds * 1000));
    const label = `reaction${index}`;
    const duration = Math.max(0.1, Math.min(track.durationSeconds ?? 3, durationSeconds - track.startSeconds));
    const fade = Math.min(0.5, duration / 3);
    const gain = Math.max(0, Math.min(track.gain ?? 0.58, 1));
    filters.push(
      `[${inputIndex}:a]atrim=duration=${duration},loudnorm=I=-18:TP=-3:LRA=6,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,afade=t=in:d=${Math.min(0.06, duration / 4)},afade=t=out:st=${Math.max(0, duration - fade)}:d=${fade},volume=${gain},adelay=${delayMs}|${delayMs}[${label}]`,
    );
    reactionLabels.push(`[${label}]`);
  });
  if (reactionLabels.length) {
    filters.push(`${reactionLabels.join("")}amix=inputs=${reactionLabels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${durationSeconds},atrim=duration=${durationSeconds}[reactions]`);
    filters.push("[reactions][reactionkey]sidechaincompress=threshold=0.06:ratio=4:attack=8:release=220[duckedreactions]");
    mixInputs.push("[duckedreactions]");
  }
  filters.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=longest:dropout_transition=0:normalize=0,loudnorm=I=-14:TP=-1:LRA=9,aresample=48000[mixed]`,
  );

  // The video stream is COPIED, not re-encoded: Shotstack already renders
  // the final video, so encoding it here too only burned server CPU. The
  // audio mix is unchanged. If the source cannot be copied into MP4, fall
  // back to the previous local encode.
  const videoCodec = (encode: boolean) => encode
    ? ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
    : ["-c:v", "copy"];
  const outputArgs = (encode: boolean) => [
    "-filter_complex",
    filters.join(";"),
    "-map",
    "0:v:0",
    "-map",
    "[mixed]",
    ...videoCodec(encode),
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-map_metadata",
    "-1",
    "-movflags",
    "+faststart",
    "-t",
    String(durationSeconds),
    outputPath,
  ];

  try {
    await execFileAsync("ffmpeg", [...args, ...outputArgs(false)], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    lastMixMethod = "video-copy";
  } catch {
    await execFileAsync("ffmpeg", [...args, ...outputArgs(true)], { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    lastMixMethod = "video-encode";
  }
}

let lastMixMethod: "video-copy" | "video-encode" | null = null;
/** For diagnostics and the benchmark: whether the last mix copied or re-encoded the video. */
export function lastMixVideoMethod(): "video-copy" | "video-encode" | null {
  return lastMixMethod;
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
