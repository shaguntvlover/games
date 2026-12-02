/** Fruit color ids. Levels and crates reference these indices (0–7). */
export const FRUIT_COUNT = 8;
export const GOLDEN_FRUIT = 7;

export const GOLDEN_COIN_BONUS = 45;
/** Each golden fruit delivered beside a crate counts as this many toward the crate fill. */
export const GOLDEN_DELIVERY_SLOTS = 2;

export interface FruitStyle {
  name: string;
  fill: string;
  dark: string;
  /** Crate stripe / HUD accent */
  accent: string;
}

export const PALETTE: FruitStyle[] = [
  { name: "carrot", fill: "#ff7c1a", dark: "#b84f0a", accent: "#ff9a38" },
  { name: "blueberry", fill: "#3d7bff", dark: "#1f4fc2", accent: "#5a92ff" },
  { name: "apple", fill: "#e83b3b", dark: "#9e1c1c", accent: "#ff5a5a" },
  { name: "green-apple", fill: "#45c94a", dark: "#1f8a2a", accent: "#3dc24a" },
  { name: "grapes", fill: "#7b3dff", dark: "#4a16b8", accent: "#9b5cff" },
  { name: "banana", fill: "#ffd23a", dark: "#c99a00", accent: "#ffe566" },
  { name: "watermelon", fill: "#ff5c8a", dark: "#c41e56", accent: "#ff78a8" },
  { name: "golden", fill: "#ffd54a", dark: "#c9a227", accent: "#fff3b0" },
];

export function fruitLabel(k: number): string {
  return PALETTE[k]?.name ?? "fruit";
}

/** Candy gloss only on fully round pickups (berry + apples). */
export function fruitUsesShine(k: number): boolean {
  return k === 1 || k === 2 || k === 3;
}

/** Road cell with exactly one open neighbor — good for a lone bonus fruit. */
export function isDeadEndSpur(L: { cols: number; rows: number; wall: Uint8Array; board: Uint8Array }, cell: number): boolean {
  if (L.wall[cell] || L.board[cell]) return false;
  const { cols } = L;
  const x = cell % cols;
  const y = Math.floor(cell / cols);
  let open = 0;
  for (let d = 0; d < 4; d++) {
    const nx = x + [1, 0, -1, 0][d];
    const ny = y + [0, 1, 0, -1][d];
    if (nx < 0 || ny < 0 || nx >= L.cols || ny >= L.rows) continue;
    const n = ny * cols + nx;
    if (!L.wall[n] && !L.board[n]) open++;
  }
  return open === 1;
}