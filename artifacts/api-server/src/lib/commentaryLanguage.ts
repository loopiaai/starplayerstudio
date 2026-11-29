export const commentaryLanguages = ["en", "es", "pt-BR", "ar"] as const;
export type CommentaryLanguage = typeof commentaryLanguages[number];

export const languageDirection: Record<CommentaryLanguage, string> = {
  en: "English. Use natural live football commentary, not a translation of foreign catchphrases.",
  es: "Native Spanish as used in Spain's football broadcasts. Use idiomatic Spanish football vocabulary, not English sentence structures.",
  "pt-BR": "Native Brazilian Portuguese, with Brazilian futebol vocabulary and rhythmic live match delivery. Never use European Portuguese phrasing.",
  ar: "Modern Standard Arabic in a clear pan-Arab football broadcast register. Write spoken text in Arabic script, not transliteration.",
};

export function commentaryLanguage(value: string): CommentaryLanguage {
  if (!commentaryLanguages.includes(value as CommentaryLanguage)) throw new Error("UNSUPPORTED_COMMENTARY_LANGUAGE");
  return value as CommentaryLanguage;
}

export function highlightIntroduction(language: CommentaryLanguage): string {
  return { en: "Here we go!", es: "¡Vamos allá!", "pt-BR": "Vamos nessa!", ar: "هيا بنا!" }[language];
}
