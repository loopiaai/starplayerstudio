const DAY_MS = 24 * 60 * 60 * 1000;

export function retentionCutoff(now = Date.now()): Date {
  // Match the seven-day period disclosed in the uploader.
  return new Date(now - 7 * DAY_MS);
}

export function mediaExpired(createdAt: Date): boolean {
  return createdAt.getTime() <= retentionCutoff().getTime();
}
