export function suppliedNames(playerName: string | null, teamName: string | null): string[] {
  return [playerName, teamName].map((name) => name?.trim() ?? "").filter(Boolean);
}

export function mentionsName(text: string, name: string): boolean {
  const normalise = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase("en-GB").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return ` ${normalise(text)} `.includes(` ${normalise(name)} `);
}
