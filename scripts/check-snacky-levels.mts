// Replays each level's solver path through the engine's rules and checks it wins.
import { readFileSync } from "node:fs";
// @ts-ignore: Node runs this file with type stripping, so the .ts extension is required
import { parseLevel, initialState, solve, slide, fieldClear, type LevelData } from "../lib/snacky/level.ts";

const levels = JSON.parse(readFileSync(new URL("../lib/snacky/levels.json", import.meta.url), "utf8")) as LevelData[];
let bad = 0;
levels.forEach((d, i) => {
  const L = parseLevel(d);
  const r = solve(L, initialState(L), 200000, fieldClear);
  if (r.moves < 0) {
    bad++;
    console.log(`level ${i + 1}: no solution found (budgetHit=${r.budgetHit})`);
    return;
  }
  let s = initialState(L);
  for (const dir of r.path) {
    const next = slide(L, s, dir);
    if (!next) {
      bad++;
      console.log(`level ${i + 1}: replay failed`);
      return;
    }
    s = next;
  }
  if (!fieldClear(s)) {
    bad++;
    console.log(`level ${i + 1}: replay did not win`);
  }
});
console.log(`checked ${levels.length} levels, ${bad} problems`);
