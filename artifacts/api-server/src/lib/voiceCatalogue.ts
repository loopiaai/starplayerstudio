import type { CommentaryLanguage } from "./commentaryLanguage";

type CatalogueVoice = { name: string; previewUrl: string; languages?: CommentaryLanguage[]; previewUrls?: Record<string, string> };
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
