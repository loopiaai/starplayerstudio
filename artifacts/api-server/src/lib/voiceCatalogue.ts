import type { CommentaryLanguage } from "./commentaryLanguage";

type CatalogueVoice = { name: string; previewUrl: string; languages?: CommentaryLanguage[]; previewUrls?: Record<string, string> };

export type GoalCallStyle = "explosive" | "rapid" | "gritty" | "dramatic" | "lyrical" | "tactical" | "classic" | "warm";

export type CommentaryVoicePerformance = {
  direction: string;
  goalCallStyle: GoalCallStyle;
  speed: number;
  /** How long this voice holds its goal cry (seconds), once measured; the briefs default to 1.2. */
  goalCrySeconds?: number;
};
/** App-owned names and neutral auditions; never use a customer's clip as a demo. */
export const voiceCatalogue: Record<string, CatalogueVoice> = Object.fromEntries([
  ["9rR45HW0vcBmpCbkc4m9", "Nathaniel — Matchday Pro", "matchday-pro"],
  ["5yxxAsPSblJFgzmGPID3", "Toby — Southern Matchday", "southern-caller"],
  ["euv8HtSJzYx5ZagGoj6l", "Elliot — Northern Matchday", "northern-caller"],
  ["GzxksUrWRrk9tFrELoIQ", "Fraser — Scottish Matchday", "scottish-caller"],
  ["3yYws6XCYZg6jQAvPmEx", "Max — Explosive Matchday", "power-caller"],
  ["7FpGlLjWT73imQl5Tvwl", "Jack — Fast-Paced Matchday", "rapid-fire-caller"],
  ["NflOKZtAoTwEuos34jhH", "Ben — High-Energy Matchday", "gritty-caller"],
  ["fUQhiPmk7ACM3eYmZLS8", "Jude — Expressive Matchday", "big-moment-caller"],
  ["FH5Hsf2BnFEdzfZzHNKG", "Caleb — Dramatic Matchday", "rising-caller"],
  ["obshAI5FXKn65jhfMvHh", "Theo — Lyrical Matchday", "lyrical-caller"],
  ["8fHFx4ejZ6Y0VC0EtwXP", "Rory — Tactical Matchday", "tactical-analyst"],
  ["r6SPDMKgXJUZiMYXIuUc", "Lewis — Touchline Analyst", "touchline-analyst"],
  ["kYrMKf3i1zezntcj0J5K", "Owen — Matchday Analyst", "match-reader"],
  ["IKne3meq5aSn9XLyUdCD", "Charlie — Australian Energy", "australian-caller"],
  ["SOYHLrjzK2X1ezoPC6cr", "Harry — American Power", "american-power"],
  ["TX3LPaxmHKxFdv7VOQHJ", "Liam — American Energy", "american-energy"],
  ["onwK4e9ZLuTAKqWW03F9", "Daniel — Classic British Broadcast", "classic-broadcast"],
  ["pNInz6obpgDQGcFmaJgB", "Adam — American Authority", "american-authority"],
].map(([id, name, key]) => [id, { name, previewUrl: `voice-previews/${key}.mp3` }]));

for (const [id, name, key, native] of [
  ["SxQeHbQflWybAz4UUcEn", "Diego — Spanish Stadium", "diego", "es"],
  ["pPBsFdVmaF5YyUFXSyiK", "Rafa — Brazilian Energia", "rafa", "pt-BR"],
  ["68ZJvgd1Npt0M123CuRa", "Sami — Arabic Stadium", "sami", "ar"],
] as const) {
  voiceCatalogue[id] = {
    name,
    languages: ["en", native],
    previewUrl: `voice-previews/${key}-${native}.mp3`,
    previewUrls: {
      en: `voice-previews/${key}-en.mp3`,
      [native]: `voice-previews/${key}-${native}.mp3`,
    },
  };
}

// Audio files are replaced in place. Version URLs so cached auditions cannot
// keep playing the previous, identical save call after this catalogue refresh.
for (const voice of Object.values(voiceCatalogue)) {
  voice.previewUrl += "?v=varied-calls-1";
  if (voice.previewUrls) {
    voice.previewUrls = Object.fromEntries(
      Object.entries(voice.previewUrls).map(([language, url]) => [language, `${url}?v=varied-calls-1`]),
    );
  }
}

const performanceProfiles: Record<string, CommentaryVoicePerformance> = {
  "9rR45HW0vcBmpCbkc4m9": { direction: "Polished British broadcast cadence; precise pauses and composed calls, with a crisp, unmistakable goal announcement.", goalCallStyle: "classic", speed: 1.0 },
  "5yxxAsPSblJFgzmGPID3": { direction: "Warm Southern English delivery with a conversational lift; friendly observations that brighten into a personal celebration.", goalCallStyle: "warm", speed: 1.02 },
  "euv8HtSJzYx5ZagGoj6l": { direction: "Direct Northern English rhythm; clipped phrasing, quick changes of pace and an immediate finish call.", goalCallStyle: "rapid", speed: 1.08 },
  "GzxksUrWRrk9tFrELoIQ": { direction: "Expressive Scottish English cadence; vivid short calls that rise into a dramatic release.", goalCallStyle: "dramatic", speed: 1.0 },
  "3yYws6XCYZg6jQAvPmEx": { direction: "Powerful stadium caller; build tension briefly, then deliver a full-volume, sustained celebration on a verified goal.", goalCallStyle: "explosive", speed: 1.04 },
  "7FpGlLjWT73imQl5Tvwl": { direction: "Rapid-fire play-by-play; compact action verbs, sharp transitions and a punchy goal burst.", goalCallStyle: "rapid", speed: 1.1 },
  "NflOKZtAoTwEuos34jhH": { direction: "Gritty, assertive match voice; decisive language and a rough-edged reaction to the decisive moment.", goalCallStyle: "gritty", speed: 1.04 },
  "fUQhiPmk7ACM3eYmZLS8": { direction: "Highly expressive performance; let the emotion swell naturally and open up fully for a verified goal.", goalCallStyle: "explosive", speed: 1.02 },
  "FH5Hsf2BnFEdzfZzHNKG": { direction: "Cinematic tension-to-release; deliberate setup, then a dramatic and unmistakable goal cry.", goalCallStyle: "dramatic", speed: 0.98 },
  "obshAI5FXKn65jhfMvHh": { direction: "Flowing, lyrical phrasing with vivid movement descriptions; stay concise and give the finish a memorable lift.", goalCallStyle: "lyrical", speed: 0.98 },
  "8fHFx4ejZ6Y0VC0EtwXP": { direction: "Tactical and concise; notice space and sequence, then call the verified outcome clearly without overplaying routine action.", goalCallStyle: "tactical", speed: 0.98 },
  "r6SPDMKgXJUZiMYXIuUc": { direction: "Close-to-the-pitch touchline voice; observant, warm and spontaneous, with a clear lift at the decisive moment.", goalCallStyle: "warm", speed: 1.02 },
  "kYrMKf3i1zezntcj0J5K": { direction: "Analytical British broadcast style; explain the build briefly, then switch to a sharp, controlled reaction.", goalCallStyle: "tactical", speed: 0.99 },
  "IKne3meq5aSn9XLyUdCD": { direction: "Open, conversational Australian sports cadence; relaxed observations turn into broad, energetic calls.", goalCallStyle: "explosive", speed: 1.04 },
  "SOYHLrjzK2X1ezoPC6cr": { direction: "Big American play-by-play delivery; bold, powerful declarations and a clear high-impact goal call.", goalCallStyle: "explosive", speed: 1.05 },
  "TX3LPaxmHKxFdv7VOQHJ": { direction: "Fast American sports rhythm; lively, compact reactions with an emphatic finish call.", goalCallStyle: "rapid", speed: 1.1 },
  "onwK4e9ZLuTAKqWW03F9": { direction: "Traditional British commentary; measured, elegant phrasing and a classic but unmistakable goal announcement.", goalCallStyle: "classic", speed: 0.98 },
  "pNInz6obpgDQGcFmaJgB": { direction: "Authoritative American broadcast tone; steady and grounded through the build, decisive on the outcome.", goalCallStyle: "classic", speed: 0.99 },
  "SxQeHbQflWybAz4UUcEn": { direction: "Spanish stadium caller; urgent rhythmic build-up and a full-breath goal celebration in Spanish or English, matching the selected language.", goalCallStyle: "explosive", speed: 1.04 },
  "pPBsFdVmaF5YyUFXSyiK": { direction: "Original Brazilian football broadcast energy; rhythmic, exuberant calls and a sustained native-language or English goal celebration.", goalCallStyle: "explosive", speed: 1.04 },
  "68ZJvgd1Npt0M123CuRa": { direction: "Original Arabic stadium performance; melodic, rhythmic intensity and a strong native-language or English goal call.", goalCallStyle: "dramatic", speed: 1.02 },
};

const fallbackPerformance: CommentaryVoicePerformance = {
  direction: "Use this selected voice's natural timbre and cadence for live football play-by-play. Vary sentence shape and action verbs; make a verified goal explicit and emotionally clear.",
  goalCallStyle: "explosive",
  speed: 1.04,
};

export function getCommentaryVoicePerformance(voiceId: string): CommentaryVoicePerformance {
  return performanceProfiles[voiceId] ?? fallbackPerformance;
}

const localizedGoalCalls: Record<CommentaryLanguage, Record<GoalCallStyle, { full: string; short: string }>> = {
  en: {
    explosive: { full: "Gooooal! What a finish!", short: "Gooooal!" },
    rapid: { full: "GOAL! It's in!", short: "GOAL!" },
    gritty: { full: "Goal! Get in!", short: "Goal!" },
    dramatic: { full: "Gooooooal! What a moment!", short: "Gooooal!" },
    lyrical: { full: "Goal! A finish to remember!", short: "Goal!" },
    tactical: { full: "Goal! There it is.", short: "Goal!" },
    classic: { full: "Goal! A fine finish.", short: "Goal!" },
    warm: { full: "Goal! What a lovely finish!", short: "Goal!" },
  },
  es: {
    explosive: { full: "¡Gooooool! ¡Qué golazo!", short: "¡Gooooool!" },
    rapid: { full: "¡Gol! ¡Está dentro!", short: "¡Gol!" },
    gritty: { full: "¡Goooool! ¡Qué remate!", short: "¡Goooool!" },
    dramatic: { full: "¡Gooooool! ¡La mandó adentro!", short: "¡Gooooool!" },
    lyrical: { full: "¡Gol! ¡Para el recuerdo!", short: "¡Gol!" },
    tactical: { full: "¡Gol! ¡Ahí está!", short: "¡Gol!" },
    classic: { full: "¡Gol! ¡Qué buena definición!", short: "¡Gol!" },
    warm: { full: "¡Gol! ¡Qué gran definición!", short: "¡Gol!" },
  },
  "pt-BR": {
    explosive: { full: "Gooooool! Que golaço!", short: "Gooooool!" },
    rapid: { full: "Gooool! Tá lá dentro!", short: "Gooool!" },
    gritty: { full: "É gol! Tá lá!", short: "É gol!" },
    dramatic: { full: "Gooooool! Que momento!", short: "Gooooool!" },
    lyrical: { full: "Gol! Um momento para lembrar!", short: "Gol!" },
    tactical: { full: "Gol! Tá na rede.", short: "Gol!" },
    classic: { full: "Gol! Que bela finalização.", short: "Gol!" },
    warm: { full: "Gol! Que bela finalização!", short: "Gol!" },
  },
  ar: {
    explosive: { full: "جوووول! يا لها من نهاية!", short: "جوووول!" },
    rapid: { full: "هدف! الكرة في الشباك!", short: "هدف!" },
    gritty: { full: "جووول! يا سلام!", short: "جووول!" },
    dramatic: { full: "جوووووووول! يا سلااام!", short: "جوووول!" },
    lyrical: { full: "هدف! لقطة ستبقى في الذاكرة!", short: "هدف!" },
    tactical: { full: "هدف! الكرة في الشباك.", short: "هدف!" },
    classic: { full: "هدف! إنهاء رائع.", short: "هدف!" },
    warm: { full: "هدف! يا لها من لقطة جميلة!", short: "هدف!" },
  },
};

export function verifiedGoalCall(
  language: CommentaryLanguage,
  style: GoalCallStyle,
  availableSeconds: number,
): string {
  const call = localizedGoalCalls[language][style];
  return availableSeconds < 1.55 ? call.short : call.full;
}

/**
 * Each commentator's real speaking speed (words per second), measured from
 * their own audition recordings with leading/trailing silence removed.
 * Commentators differ a lot (about 1.4–3.0), so the writer must use the
 * selected voice's own pace, never one general figure.
 */
const measuredPace: Record<string, Partial<Record<CommentaryLanguage, number>>> = {
  "9rR45HW0vcBmpCbkc4m9": {"en": 2.18},
  "5yxxAsPSblJFgzmGPID3": {"en": 2.17},
  "euv8HtSJzYx5ZagGoj6l": {"en": 3.01},
  "GzxksUrWRrk9tFrELoIQ": {"en": 2.22},
  "3yYws6XCYZg6jQAvPmEx": {"en": 2.19},
  "7FpGlLjWT73imQl5Tvwl": {"en": 2.11},
  "NflOKZtAoTwEuos34jhH": {"en": 2.28},
  "fUQhiPmk7ACM3eYmZLS8": {"en": 1.86},
  "FH5Hsf2BnFEdzfZzHNKG": {"en": 1.95},
  "obshAI5FXKn65jhfMvHh": {"en": 1.81},
  "8fHFx4ejZ6Y0VC0EtwXP": {"en": 2.45},
  "r6SPDMKgXJUZiMYXIuUc": {"en": 2.78},
  "kYrMKf3i1zezntcj0J5K": {"en": 2.84},
  "IKne3meq5aSn9XLyUdCD": {"en": 2.41},
  "SOYHLrjzK2X1ezoPC6cr": {"en": 1.63},
  "TX3LPaxmHKxFdv7VOQHJ": {"en": 2.62},
  "onwK4e9ZLuTAKqWW03F9": {"en": 2.03},
  "pNInz6obpgDQGcFmaJgB": {"en": 2.23},
  "SxQeHbQflWybAz4UUcEn": {"es": 1.37, "en": 2.76},
  "pPBsFdVmaF5YyUFXSyiK": {"pt-BR": 1.43, "en": 1.48},
  "68ZJvgd1Npt0M123CuRa": {"ar": 1.59, "en": 2.28},
};
const defaultPace: Record<CommentaryLanguage, number> = { en: 2.2, es: 2.2, "pt-BR": 2.2, ar: 2.0 };

export function voicePace(voiceId: string, language: CommentaryLanguage): number {
  const measured = measuredPace[voiceId]?.[language] ?? measuredPace[voiceId]?.en;
  // Auditions include dramatic pauses and held cries; never plan slower than 1.5 words/s.
  return Math.max(1.5, Math.min(3.2, measured ?? defaultPace[language]));
}
