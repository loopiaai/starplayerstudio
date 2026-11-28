export type FocusMode = "team" | "player";
export type PlayerRole = "goalkeeper" | "defender" | "midfielder" | "forward" | "unspecified";

export type StoryFocusInput = {
  focusMode: FocusMode;
  playerName?: string;
  teamName: string;
  playerRole?: PlayerRole;
  playerCue?: string;
  focusNote?: string;
};

export type NormalizedStoryFocus = {
  focusMode: FocusMode;
  playerName: string | null;
  teamName: string;
  playerRole: PlayerRole | null;
  playerCue: string | null;
  focusNote: string | null;
};

/** Team stories have no forced hero; player spotlights need a named subject. */
export function normalizeStoryFocus(input: StoryFocusInput): NormalizedStoryFocus | null {
  const teamName = input.teamName.trim();
  const playerName = input.playerName?.trim() || null;
  if (!teamName || (input.focusMode === "player" && !playerName)) return null;
  if (input.focusMode === "team") {
    return {
      focusMode: "team",
      playerName: null,
      teamName,
      playerRole: null,
      playerCue: null,
      focusNote: input.focusNote?.trim() || null,
    };
  }
  return {
    focusMode: "player",
    playerName,
    teamName,
    playerRole: input.playerRole ?? "unspecified",
    playerCue: input.playerCue?.trim() || null,
    focusNote: input.focusNote?.trim() || null,
  };
}
