// Rewards for Snacky Dash. Boosters (Shuffle, Undo, Magnet) are only ever earned with stars:
//  - a level's first 3-star clear pays one Shuffle and one Undo
//  - stars also fill a gift meter. The gift needs a random 3, 6, 9, 12 or 15 stars, and the number only
//    changes once the gift is opened. Gifts cycle Magnet, Shuffle, Undo, Magnet, Shuffle, Undo...
// All of it is pure, so it can be tested without the game.

export type Booster = "shuffle" | "undo" | "magnet";

/** Gift goals are multiples of this, up to GIFT_MAX stars. */
export const GIFT_STEP = 3;
export const GIFT_MAX = 15;
/** A brand-new player's first gift. */
export const FIRST_GIFT_GOAL = 6;
/** What older saves counted per gift before the goal was random. */
export const LEGACY_STARS_PER_GIFT = 9;

const CYCLE: Booster[] = ["magnet", "shuffle", "undo"];

/** The booster paid by the k-th gift (k starts at 1). */
export const boosterAt = (k: number): Booster => CYCLE[(k - 1) % CYCLE.length];

/** A random gift goal: 3, 6, 9, 12 or 15. */
export const pickGoal = (rand: () => number = Math.random) => GIFT_STEP * (1 + Math.min(GIFT_MAX / GIFT_STEP - 1, Math.floor(rand() * (GIFT_MAX / GIFT_STEP))));

export const totalStars = (stars: Record<number, number>) => Object.values(stars).reduce((a, b) => a + b, 0);

/** True when the meter has reached its goal and the gift can be opened. */
export const giftReady = (giftStars: number, giftGoal: number) => giftStars >= giftGoal;

export interface Earned {
  /** This clear was the level's first 3-star clear. */
  clear: boolean;
  shuffles: number;
  undos: number;
  /** New stars this clear added to the best-ever total, and so to the gift meter. */
  gained: number;
}

/** Works out what a finished level pays. `got` is the stars earned this run (1 to 3). */
export function earnStars(stars: Record<number, number>, level: number, got: number): { stars: Record<number, number>; earned: Earned } {
  const prev = stars[level] ?? 0;
  const best = Math.max(prev, got);
  const clear = got === 3 && prev < 3;
  return {
    stars: { ...stars, [level]: best },
    earned: { clear, shuffles: clear ? 1 : 0, undos: clear ? 1 : 0, gained: best - prev },
  };
}

export interface GiftMeter {
  /** Stars collected toward the current gift. */
  giftStars: number;
  /** Stars the current gift needs: 3, 6, 9, 12 or 15. */
  giftGoal: number;
  /** Gifts opened so far. */
  gifts: number;
}

/**
 * Opens the gift if the meter is full. Stars past the goal carry over, and the next goal is picked now
 * (and only now). Returns null when the meter is not full.
 */
export function openGift(m: GiftMeter, rand: () => number = Math.random): { booster: Booster; meter: GiftMeter } | null {
  if (!giftReady(m.giftStars, m.giftGoal)) return null;
  return {
    booster: boosterAt(m.gifts + 1),
    meter: { giftStars: m.giftStars - m.giftGoal, giftGoal: pickGoal(rand), gifts: m.gifts + 1 },
  };
}

/** Meter for a save from before random goals: the stars past the old 9-per-gift count, capped at the goal. */
export function legacyMeter(stars: Record<number, number>, legacyGifts: number, rand: () => number = Math.random): GiftMeter {
  const giftGoal = pickGoal(rand);
  return { giftGoal, gifts: legacyGifts, giftStars: Math.min(giftGoal, Math.max(0, totalStars(stars) - LEGACY_STARS_PER_GIFT * legacyGifts)) };
}
