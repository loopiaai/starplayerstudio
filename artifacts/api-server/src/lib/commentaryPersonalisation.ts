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
  const missing = names.filter((name) =>
    !segments.some((segment) => mentionsName(segment.spokenText, name)));
  if (!missing.length) return segments;
  if (segments[0].delivery.startsWith("CONFIRMED_GOAL_CALL")) {
    // Preserve the verified goal; append only names that the model omitted.
    return [{
      ...segments[0],
      spokenText: `${segments[0].spokenText} ${missing.join(". ")}.`,
    }, ...segments.slice(1)];
  }
  const first = segments[0];
  if (first.startSeconds === 0) {
    return [{
      ...first,
      spokenText: `${missing.join(". ")}. ${first.spokenText}`,
    }, ...segments.slice(1)];
  }
  return [{
    startSeconds: 0,
    targetDurationSeconds: Math.min(1.5, first.startSeconds),
    spokenText: `${missing.join(". ")}. ${highlightIntroduction(language)}`,
    delivery: "brief, natural highlight introduction",
  }, ...segments];
}
