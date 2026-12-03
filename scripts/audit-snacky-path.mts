// Validates every slide step keeps the train on road tiles with a connected body chain.
import { readFileSync } from "node:fs";
import {
  parseLevel,
  initialState,
  slideWithTrace,
  assertTrainOnRoad,
  solve,
  fieldClear,
  type LevelData,
} from "../lib/snacky/level.ts";

const levels = JSON.parse(
  readFileSync(new URL("../lib/snacky/levels-complex.json", import.meta.url), "utf8"),
) as LevelData[];

let bad = 0;
for (let li = 0; li < levels.length; li++) {
  const L = parseLevel(levels[li]!);
  let s = initialState(L);
  try {
    assertTrainOnRoad(L, s);
  } catch (e) {
    bad++;
    console.log(`level ${li + 1}: invalid initial state`, (e as Error).message);
    continue;
  }
  const sol = solve(L, s, 80000, fieldClear);
  if (sol.moves < 0) continue;
  for (const d of sol.path) {
    const trace = slideWithTrace(L, s, d);
    if (!trace.ok) {
      bad++;
      console.log(`level ${li + 1}: slide failed dir ${d}`);
      break;
    }
    for (const st of trace.steps) {
      try {
        assertTrainOnRoad(L, st.state);
      } catch (e) {
        bad++;
        console.log(`level ${li + 1}: off-road step`, (e as Error).message);
      }
    }
    // Head path must only use 4-neighbor steps
    const cells = [s.head, ...trace.steps.map((x) => x.state.head)];
    const cols = L.cols;
    for (let i = 1; i < cells.length; i++) {
      const a = cells[i - 1]!;
      const b = cells[i]!;
      const dx = (b % cols) - (a % cols);
      const dy = Math.floor(b / cols) - Math.floor(a / cols);
      if (Math.abs(dx) + Math.abs(dy) !== 1 || (dx !== 0 && dy !== 0)) {
        bad++;
        console.log(`level ${li + 1}: non-adjacent head step ${a} -> ${b}`);
      }
    }
    if (!trace.stopped && trace.steps.length) {
      bad++;
      console.log(`level ${li + 1}: open slide did not stop`);
    }
    s = trace.final;
  }
}
console.log(`audit done, ${bad} problems (levels ${levels.length})`);