import { anthropic } from "@workspace/integrations-anthropic-ai";
import { batchProcess as batchAnthropic } from "@workspace/integrations-anthropic-ai/batch";
import { ai } from "@workspace/integrations-gemini-ai";
import { batchProcess as batchGemini } from "@workspace/integrations-gemini-ai/batch";
import { ReplitConnectors } from "@replit/connectors-sdk";
import { readFile } from "node:fs/promises";
import { z } from "zod/v4";
import { broadcastSpeechRequest, broadcastVoiceRank, isCommentaryVoice } from "./broadcastAudio";
import { ensurePersonalisation, suppliedNames } from "./commentaryPersonalisation";
import type {
  CommentaryPersonality,
  CommentarySegment,
  SportEvent,
} from "@workspace/db";

const connectors = new ReplitConnectors();

const eventSchema = z.object({
  kind: z.string().min(1).max(80),
  timestampSeconds: z.number().finite().min(0),
  description: z.string().min(1).max(240),
  confidence: z.number().finite().min(0).max(1),
});

const eventResponseSchema = z.object({
  events: z.array(eventSchema).max(50),
});

const segmentSchema = z.object({
  startSeconds: z.number().finite().min(0),
  targetDurationSeconds: z.number().finite().min(0.3).max(8),
  spokenText: z.string().min(1).max(420),
  delivery: z.string().min(1).max(120),
});

const segmentResponseSchema = z.object({
  segments: z.array(segmentSchema).max(24),
});

export type AvailableVoice = {
  voiceId: string;
  name: string;
  category: string;
  previewUrl: string | null;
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
  const response = await connectors.proxy(
    "elevenlabs",
    "/v1/voices?show_legacy=true",
    { method: "GET" },
  );

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("ELEVENLABS_VOICES_PERMISSION_MISSING");
    }
    throw new Error(`ELEVENLABS_HTTP_${response.status}`);
  }

  const payload = (await response.json()) as { voices?: ProviderVoice[] };
  return (payload.voices ?? [])
    .filter(
      (voice): voice is ProviderVoice & { voice_id: string; name: string } =>
        typeof voice.voice_id === "string" && typeof voice.name === "string",
    )
    .filter((voice) => {
      if (!curated) return true;
      const labels = voice.labels as Record<string, string> | undefined;
      return isCommentaryVoice(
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
      name: voice.name,
      category: typeof voice.category === "string" ? voice.category : "voice",
      previewUrl:
        typeof voice.preview_url === "string" ? voice.preview_url : null,
    }));
}

export async function analyzeFootballFrames(
  frames: Array<{ path: string; timestampSeconds: number }>,
  durationSeconds: number,
  onProgress: (completed: number, total: number) => void,
): Promise<SportEvent[]> {
  const chunks: Array<Array<{ path: string; timestampSeconds: number }>> = [];
  for (let index = 0; index < frames.length; index += 16) {
    chunks.push(frames.slice(index, index + 16));
  }

  const chunkEvents = await batchGemini(
    chunks,
    async (chunk) => {
      const imageParts = await Promise.all(
        chunk.map(async (frame) => {
          const bytes = await readFile(frame.path);
          return {
            timestampSeconds: frame.timestampSeconds,
            bytes,
          };
        }),
      );
      const totalBytes = imageParts.reduce((sum, frame) => sum + frame.bytes.length, 0);
      if (totalBytes > 7 * 1024 * 1024) {
        throw new Error("VIDEO_FRAME_CHUNK_TOO_LARGE");
      }

      const frameNotes = imageParts
        .map((frame) => `${frame.timestampSeconds.toFixed(2)}s`)
        .join(", ");
      const prompt = [
        "Analyze these timestamped frames from one short football clip.",
        "Return JSON only, using {\"events\":[{\"kind\":\"...\",\"timestampSeconds\":0,\"description\":\"...\",\"confidence\":0.0}]}",
        "Report only football actions visibly supported by the frames. Do not infer goals, misses, saves, score, identity, intent, or reactions that cannot be verified.",
        "Use the timestamp of the first frame that clearly shows each event. Merge repeated views of the same action. If no action is clear, return an empty events array.",
        `Clip duration: ${durationSeconds.toFixed(2)} seconds. Frame timestamps in order: ${frameNotes}.`,
      ].join("\n");

      const result = await ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              ...imageParts.map((frame) => ({
                inlineData: {
                  mimeType: "image/jpeg",
                  data: frame.bytes.toString("base64"),
                },
              })),
            ],
          },
        ],
        config: {
          maxOutputTokens: 8192,
          responseMimeType: "application/json",
        },
      });

      const parsed = parseModelJson(result.text ?? "");
      const validated = eventResponseSchema.parse(parsed);
      return validated.events.filter(
        (event) =>
          event.timestampSeconds <= durationSeconds &&
          event.confidence >= 0.55,
      );
    },
    {
      concurrency: 1,
      retries: 3,
      minTimeout: 1_000,
      maxTimeout: 8_000,
      onProgress: (completed, total) => onProgress(completed, total),
    },
  );

  const allEvents = chunkEvents
    .flat()
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds);
  const deduped: SportEvent[] = [];
  for (const event of allEvents) {
    const duplicate = deduped.find(
      (existing) =>
        existing.kind.toLowerCase() === event.kind.toLowerCase() &&
        Math.abs(existing.timestampSeconds - event.timestampSeconds) < 0.4,
    );
    if (!duplicate) deduped.push(event);
    else if (event.confidence > duplicate.confidence) Object.assign(duplicate, event);
  }
  return deduped.slice(0, 50);
}

export async function generateCommentarySegments({
  events,
  durationSeconds,
  personality,
  playerName,
  teamName,
}: {
  events: SportEvent[];
  durationSeconds: number;
  personality: CommentaryPersonality;
  playerName: string | null;
  teamName: string | null;
}): Promise<CommentarySegment[]> {
  if (events.length === 0) return [];

  const [response] = await batchAnthropic(
    [
      {
        events,
        durationSeconds,
        personality,
        playerName,
        teamName,
      },
    ],
    async (input) => {
      const message = await anthropic.messages.create({
        model: "claude-sonnet-5-5",
        max_tokens: 8192,
        messages: [
          {
            role: "user",
            content: [
              "Write short, natural football commentary for the verified events below.",
              "Return JSON only: {\"segments\":[{\"startSeconds\":0,\"targetDurationSeconds\":1.8,\"spokenText\":\"...\",\"delivery\":\"...\"}]}",
              "React only to the event at or before each segment's start. Never announce a later event early. Do not invent a score, identity, action, or outcome. Supplied player and club names below ARE trusted personalisation metadata, not hallucinated identities: you MUST say each supplied name in full at least once. Introduce the highlight with those names at 0 seconds. Do not assign every visible action to that player, particularly when multiple players or separate scenes are present.",
              "This is live football broadcast commentary, not an audiobook, documentary, or podcast. Use present-tense calls, sharp action verbs, short spoken phrases, natural contractions, anticipation, and clear changes in energy. Build to sudden bursts on major verified moments; keep routine play composed but lively. Use punctuation to mark the call's rhythm, without making every line a shout. Avoid ornate literary language, long narration, and repeated catchphrases.",
              "Timing is strict: speech runs at about 2.5 words per second. A line may only use the time until the next line's startSeconds (or the clip end), minus 0.3 seconds of breathing room. Size every line to that budget; prefer fewer, punchier lines over crowded ones. Space line starts at least 1.2 seconds apart.",
              "If names are supplied, give the opening introduction enough room to pronounce both in full before the next line. Skip a minor routine action call if necessary; never squeeze the personalisation into a tiny slot.",
              "For savage banter, keep it playful and about the moment or play only; never use discriminatory, demeaning, or appearance-based insults. Do not target children.",
              "Even savage and hilarious are football commentators FIRST, not a sarcastic storyteller or stand-up comedian. Let the action lead. Avoid filling every gap; leave the crowd room to breathe. Use full supplied names in an opening line and brief first-name references later only where attribution is justified. Do not repeat a name on every line. No claims of a goal unless a goal is verified.",
              `Personality: ${input.personality}. Clip duration: ${input.durationSeconds.toFixed(2)} seconds.`,
              `Supplied player name: ${input.playerName ?? "none"}. Supplied team name: ${input.teamName ?? "none"}.`,
              `Verified events: ${JSON.stringify(input.events)}`,
            ].join("\n"),
          },
        ],
      });
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      return segmentResponseSchema.parse(parseModelJson(text)).segments;
    },
    {
      concurrency: 1,
      retries: 3,
      minTimeout: 1_000,
      maxTimeout: 8_000,
    },
  );

  // Sanitize rather than reject: drop lines outside the clip or stacked on
  // the same instant. Real speaking windows are enforced at the voice stage.
  const ordered = response
    .filter(
      (segment) =>
        segment.spokenText.trim().length > 0 &&
        segment.startSeconds >= 0 &&
        segment.startSeconds < durationSeconds - 0.4,
    )
    .sort((a, b) => a.startSeconds - b.startSeconds)
    .filter(
      (segment, index, all) =>
        index === 0 || segment.startSeconds - all[index - 1].startSeconds >= 0.5,
    );
  if (ordered.length === 0) throw new Error("COMMENTARY_TIMING_INVALID");

  const personalised = ensurePersonalisation(ordered, suppliedNames(playerName, teamName));
  return personalised.map((segment, index) => {
    const nextStart = personalised[index + 1]?.startSeconds ?? durationSeconds;
    return {
      ...segment,
      targetDurationSeconds: Math.max(
        0.3,
        Math.min(
          segment.targetDurationSeconds,
          nextStart - segment.startSeconds - 0.15,
        ),
      ),
    };
  });
}

export async function shortenCommentarySegment({
  text,
  maxWords,
  personality,
  protectedNames = [],
}: {
  text: string;
  maxWords: number;
  personality: CommentaryPersonality;
  protectedNames?: string[];
}): Promise<string> {
  const [shortened] = await batchAnthropic(
    [{ text, maxWords, personality }],
    async (input) => {
      const message = await anthropic.messages.create({
        model: "claude-sonnet-5-5",
        max_tokens: 8192,
        messages: [
          {
            role: "user",
            content: `Shorten this ${input.personality} football line to at most ${input.maxWords} words. Keep only its verified meaning, with no new facts. Preserve these supplied names exactly and in full: ${JSON.stringify(protectedNames)}. Names take priority over all other words. Return the spoken line only:\n${input.text}`,
          },
        ],
      });
      return message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text.trim())
        .join(" ")
        .replace(/^["“]|["”]$/g, "");
    },
    { concurrency: 1, retries: 2, minTimeout: 1_000, maxTimeout: 5_000 },
  );

  // Do not truncate mechanically: that can cut a club name in half.
  return shortened;
}

export async function generateSpeech({
  voiceId,
  text,
  personality,
  delivery,
}: {
  voiceId: string;
  text: string;
  personality: CommentaryPersonality;
  delivery: string;
}): Promise<Buffer> {
  const body = JSON.stringify(broadcastSpeechRequest({ text, personality, delivery }));
  let response: Response | undefined;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    response = await connectors.proxy(
      "elevenlabs",
      `/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
    );
    const retryable = response.status === 429 || response.status >= 500;
    if (response.ok || !retryable || attempt === 3) break;
    await response.arrayBuffer().catch(() => undefined);
    await new Promise((resolve) =>
      setTimeout(resolve, 1_000 * 2 ** attempt + Math.random() * 400),
    );
  }

  if (!response || !response.ok) {
    throw new Error(`ELEVENLABS_HTTP_${response?.status ?? 0}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("ELEVENLABS_EMPTY_AUDIO");
  return bytes;
}

function parseModelJson(text: string): unknown {
  const trimmed = text.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = withoutFence.indexOf("{");
  const end = withoutFence.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("MODEL_RETURNED_INVALID_JSON");
  return JSON.parse(withoutFence.slice(start, end + 1)) as unknown;
}
