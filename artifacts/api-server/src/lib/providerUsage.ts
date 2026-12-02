/**
 * What each AI provider actually used, as the providers report it: tokens for
 * Gemini and Claude, characters for ElevenLabs. Listeners (the quality
 * comparison) turn these into measured cost; the pipeline logs them per call.
 */
export type ProviderUsage =
  | { provider: "gemini"; model: string; purpose: string; inputTokens: number; outputTokens: number; thinkingTokens: number }
  | { provider: "claude"; model: string; purpose: string; inputTokens: number; outputTokens: number; cacheReadTokens: number }
  | { provider: "elevenlabs"; model: string; purpose: string; characters: number };

const listeners = new Set<(usage: ProviderUsage) => void>();

export function onProviderUsage(listener: (usage: ProviderUsage) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function recordProviderUsage(usage: ProviderUsage): void {
  for (const listener of listeners) {
    try { listener(usage); } catch { /* a listener never breaks a clip */ }
  }
}
