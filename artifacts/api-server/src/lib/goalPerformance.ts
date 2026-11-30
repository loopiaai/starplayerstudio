import type { CommentaryLanguage } from "./commentaryLanguage";

const goalWord: Record<CommentaryLanguage, RegExp> = {
  en: /\bgo+a+l+\b/i,
  es: /\bgo+l+\b/i,
  "pt-BR": /\bgo+l+\b/i,
  ar: /هدف|جو+ل/,
};
const sustainedGoal: Record<CommentaryLanguage, RegExp> = {
  en: /\bgo{3,}a+l+\b/i,
  es: /\bgo{3,}l+\b/i,
  "pt-BR": /\bgo{3,}l+\b/i,
  ar: /جو{3,}ل/,
};

export function goalCry(text: string, language: CommentaryLanguage): string | undefined {
  return text.match(goalWord[language])?.[0];
}

/** Both a held cry and rhythmic repeated cries are valid stadium delivery. */
export function hasCelebratoryGoalCall(text: string, language: CommentaryLanguage): boolean {
  if (sustainedGoal[language].test(text)) return true;
  const repeated = new RegExp(goalWord[language].source, "gi");
  return (text.match(repeated)?.length ?? 0) >= 2;
}
