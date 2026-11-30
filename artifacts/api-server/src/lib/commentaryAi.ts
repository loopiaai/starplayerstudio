import { ReplitConnectors } from "@replit/connectors-sdk";
import { z } from "zod/v4";
import { broadcastSpeechRequest, broadcastVoiceRank, isCommentaryVoice } from "./broadcastAudio";
import { getCommentaryVoicePerformance, voiceCatalogue } from "./voiceCatalogue";
import type { CommentaryLanguage } from "./commentaryLanguage";
import { logger } from "./logger";
import { resilientCall } from "./providerResilience";
import type { CommentaryPersonality } from "@workspace/db";

const connectors = new ReplitConnectors();

const CLAUDE_ATTEMPT_TIMEOUT_MS = 120_000;
const TTS_ATTEMPT_TIMEOUT_MS = 60_000;
const VOICE_LIST_TIMEOUT_MS = 20_000;

const logRetry = (label: string) => ({ attempt, error, delayMs }: { attempt: number; error: unknown; delayMs: number }) =>
  logger.warn({
    label, attempt, delayMs,
    errorName: error instanceof Error ? error.name : "UnknownError",
    errorCode: error instanceof Error ? error.message.slice(0, 160) : null,
  }, "Retrying provider call");

class ProviderHttpError extends Error {
  constructor(code: string, readonly status: number) {
    super(code);
    this.name = "ProviderHttpError";
  }
}

export type AvailableVoice = {
  voiceId: string;
  name: string;
  category: string;
  previewUrl: string | null;
  languages: CommentaryLanguage[];
  previewUrls: Record<string, string>;
};

type ProviderVoice = {
  voice_id?: unknown;
  name?: unknown;
  category?: unknown;
  preview_url?: unknown;
  description?: unknown;
  labels?: unknown;
};

export async function listAvailableVoices({ curated = true } = {}): Promise<AvailableVoice[]> {
  const payload = await resilientCall("elevenlabs:voices", async (signal) => {
    const response = await connectors.proxy(
      "elevenlabs",
      "/v1/voices?show_legacy=true",
      { method: "GET", signal },
    );
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        throw new Error("ELEVENLABS_VOICES_PERMISSION_MISSING");
      }
      throw new ProviderHttpError(`ELEVENLABS_HTTP_${response.status}`, response.status);
    }
    return (await response.json()) as { voices?: ProviderVoice[] };
  }, { attempts: 4, timeoutMs: VOICE_LIST_TIMEOUT_MS, onRetry: logRetry("elevenlabs:voices") });
  return (payload.voices ?? [])
    .filter(
      (voice): voice is ProviderVoice & { voice_id: string; name: string } =>
        typeof voice.voice_id === "string" && typeof voice.name === "string",
    )
    .filter((voice) => {
      if (!curated) return true;
      const labels = voice.labels as Record<string, string> | undefined;
      return Boolean(voiceCatalogue[voice.voice_id]) || isCommentaryVoice(
        `${voice.name} ${voice.description ?? ""} ${JSON.stringify(labels ?? {})}`,
        labels?.gender ?? "",
      );
    })
    .sort((a, b) => {
      const metadata = (voice: ProviderVoice) =>
        `${voice.name} ${typeof voice.description === "string" ? voice.description : ""} ${JSON.stringify(voice.labels ?? {})}`;
      return broadcastVoiceRank(metadata(b)) - broadcastVoiceRank(metadata(a));
    })
    .map((voice) => ({
      voiceId: voice.voice_id,
      name: voiceCatalogue[voice.voice_id]?.name ?? voice.name,
      category: typeof voice.category === "string" ? voice.category : "voice",
      previewUrl: voiceCatalogue[voice.voice_id]?.previewUrl ??
        (typeof voice.preview_url === "string" ? voice.preview_url : null),
      languages: voiceCatalogue[voice.voice_id]?.languages ?? ["en"],
      previewUrls: voiceCatalogue[voice.voice_id]?.previewUrls ??
        (voiceCatalogue[voice.voice_id]?.previewUrl ? { en: voiceCatalogue[voice.voice_id].previewUrl } :
          typeof voice.preview_url === "string" ? { en: voice.preview_url } : {}),
    }));
}

export type SpeechAlignment = {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
};

const alignmentSchema = z.object({
  audio_base64: z.string().min(1),
  alignment: z.object({
    characters: z.array(z.string()),
    character_start_times_seconds: z.array(z.number()),
    character_end_times_seconds: z.array(z.number()),
  }),
});

/**
 * One continuous take plus character timings (experimental one-take mode).
 * `text` already carries any inline v3 performance tags.
 */
export async function generateSpeechWithTimestamps({
  voiceId,
  text,
  personality,
  language = "en",
}: {
  voiceId: string;
  text: string;
  personality: CommentaryPersonality;
  language?: CommentaryLanguage;
}): Promise<{ audio: Buffer; alignment: SpeechAlignment }> {
  const voicePerformance = getCommentaryVoicePerformance(voiceId);
  const request = broadcastSpeechRequest({
    text: "",
    personality,
    delivery: "",
    language,
    goalCallStyle: voicePerformance.goalCallStyle,
    voiceSpeed: voicePerformance.speed,
  });
  // Tags are already placed per phrase inside the take; keep them intact.
  const body = JSON.stringify({ ...request, text });
  return resilientCall("elevenlabs:tts-one-take", async (signal) => {
    const response = await connectors.proxy(
      "elevenlabs",
      `/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body, signal },
    );
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new ProviderHttpError(`ELEVENLABS_HTTP_${response.status}`, response.status);
    }
    const parsed = alignmentSchema.parse(await response.json());
    const audio = Buffer.from(parsed.audio_base64, "base64");
    if (audio.length === 0) throw new Error("ELEVENLABS_EMPTY_AUDIO");
    return { audio, alignment: parsed.alignment };
  }, { attempts: 3, timeoutMs: 120_000, onRetry: logRetry("elevenlabs:tts-one-take") });
}
