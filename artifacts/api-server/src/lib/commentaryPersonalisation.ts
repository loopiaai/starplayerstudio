import type { CommentarySegment } from "@workspace/db";
import { highlightIntroduction, type CommentaryLanguage } from "./commentaryLanguage";

export function suppliedNames(playerName: string | null, teamName: string | null): string[] {
  return [playerName, teamName].map((name) => name?.trim() ?? "").filter(Boolean);
}

export function mentionsName(text: string, name: string): boolean {
  const normalise = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase("en-GB").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return ` ${normalise(text)} `.includes(` ${normalise(name)} `);
}

/**
 * An introduction labels the requested highlight, not an unidentified player
 * in the footage. This is also safe for compilations containing several players.
 */
export function ensurePersonalisation(
  segments: CommentarySegment[],
  names: string[],
  language: CommentaryLanguage = "en",
): CommentarySegment[] {
  if (!names.length || !segments.length) return segments;
  if (names.every((name) => segments.some((segment) => mentionsName(segment.spokenText, name)))) {
    return segments;
  }
  if (segments[0].delivery.startsWith("CONFIRMED_GOAL_CALL")) {
    // A goal at the very start must not be replaced by an introduction.
    return [{
      ...segments[0],
      spokenText: `${segments[0].spokenText} ${names.join(". ")}.`,
    }, ...segments.slice(1)];
  }
  return [{
    ...segments[0],
    startSeconds: 0,
    spokenText: `${names.join(". ")}. ${highlightIntroduction(language)}`,
    delivery: "bright, confident live match introduction, brisk and anticipatory",
  }, ...segments.slice(1)];
}
