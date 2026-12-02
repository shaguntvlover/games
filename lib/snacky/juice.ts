/** Praise callouts on strong deliveries (reference-game style). */
export const PRAISE = ["WOW!", "CRUNCHY!", "NICE!", "TASTY!", "GREAT!", "SUCCULENT!"] as const;

export function pickPraise(seed: number): string {
  return PRAISE[Math.abs(seed) % PRAISE.length];
}

/** Optional difficulty ribbon on the level intro. */
export function levelBadge(level: number): string | null {
  if (level >= 30) return "SUPER HARD";
  if (level >= 20) return "HARD";
  if (level >= 12) return "TRICKY";
  return null;
}