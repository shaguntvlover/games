// Trace Level 2 bottom-right turn: partU, cars, carForSegment behavior.
import { readFileSync } from "node:fs";
import {
  parseLevel,
  initialState,
  slideWithTrace,
  copyState,
  type LevelData,
  DX,
  DY,
} from "../lib/snacky/level.ts";

const SEG_LAG = 0.11;
const SLIDE_STEP_APPLY = 0.5;

const levels = JSON.parse(
  readFileSync(new URL("../lib/snacky/levels-complex.json", import.meta.url), "utf8"),
) as LevelData[];
const L = parseLevel(levels[1]!);
const cols = L.cols;

function trainCell(st: { head: number; body: number[] }, i: number): number {
  if (i === 0) return st.head;
  const bi = i - 1;
  return bi < st.body.length ? st.body[bi]! : -1;
}

function cellXY(c: number) {
  return { x: c % cols, y: Math.floor(c / cols) };
}

function slideSnapState(
  slideStart: ReturnType<typeof copyState>,
  steps: { state: ReturnType<typeof copyState> }[],
  partU: number,
) {
  const n = steps.length;
  const final = steps[n - 1]!.state;
  if (partU <= 0) return slideStart;
  if (partU >= n) return final;
  const seg = Math.floor(partU);
  const lt = partU - seg;
  if (lt < SLIDE_STEP_APPLY) return seg === 0 ? slideStart : steps[seg - 1]!.state;
  return steps[seg]!.state;
}

function carForSegment(
  slideStart: ReturnType<typeof copyState>,
  steps: { state: ReturnType<typeof copyState> }[],
  i: number,
  partU: number,
): number {
  if (i === 0) return -1;
  const bi = i - 1;
  const n = steps.length;
  const colorAt = (st: typeof slideStart) => (bi < st.cars.length ? st.cars[bi]! : -1);
  if (partU <= 0) return trainCell(slideStart, i) >= 0 ? colorAt(slideStart) : -1;
  if (partU >= n) {
    const fin = steps[n - 1]!.state;
    return trainCell(fin, i) >= 0 ? colorAt(fin) : -1;
  }
  for (let s = Math.max(0, Math.floor(partU)); s < n; s++) {
    const fs = steps[s]!.state;
    if (trainCell(fs, i) < 0) continue;
    const k = colorAt(fs);
    if (k >= 0) return k;
  }
  if (trainCell(slideStart, i) >= 0) {
    const k = colorAt(slideStart);
    if (k >= 0) return k;
  }
  return -1;
}

function simulateSlide(from: ReturnType<typeof initialState>, d: number, label: string) {
  const trace = slideWithTrace(L, from, d);
  if (!trace.ok || !trace.steps.length) {
    console.log(label, "no slide dir", d);
    return from;
  }
  const slideStart = copyState(from);
  const steps = trace.steps.map((r) => ({ ...r, state: copyState(r.state) }));
  const n = steps.length;
  const cells = [from.head, ...steps.map((s) => s.state.head)];
  console.log("\n===", label, "dir", d, "steps", n, "===");
  console.log("path heads:", cells.map((c) => cellXY(c)));
  const eats = steps.filter((s) => s.ate >= 0).map((s, i) => ({ step: i, ate: s.ate, at: cellXY(s.state.head) }));
  if (eats.length) console.log("eats", eats);
  const stops = steps.findIndex((s, i) => s.stop);
  console.log("stop step", stops, "final", cellXY(steps[n - 1]!.state.head), "cars", steps[n - 1]!.state.cars.length);

  // Sample u values where render gap might occur
  for (const u of [0.2, 0.5, 1.0, 1.5, 2.0, 2.5, n - 0.3, n]) {
    const applied = Math.min(n, Math.max(0, Math.ceil(u - SLIDE_STEP_APPLY)));
    const maxLen = Math.max(1 + slideStart.body.length, ...steps.map((st) => 1 + st.state.body.length));
    const carByPart: number[] = [];
    let drawn = 0;
    for (let i = 0; i < maxLen; i++) {
      const partU = u - i * SEG_LAG;
      if (partU <= 0 && trainCell(slideStart, i) < 0) break;
      if (partU >= n && trainCell(steps[n - 1]!.state, i) < 0) break;
      if (partU > 0 && partU < n) {
        const seg = Math.floor(partU);
        const after = steps[seg]!.state;
        if (trainCell(after, i) < 0 && trainCell(slideSnapState(slideStart, steps, partU), i) < 0) break;
      }
      carByPart[i] = carForSegment(slideStart, steps, i, partU);
      if (i > 0 && carByPart[i]! >= 0) drawn++;
      if (i > 0 && carByPart[i]! < 0 && trainCell(slideSnapState(slideStart, steps, partU), i) >= 0) {
        const st = slideSnapState(slideStart, steps, partU);
        console.log("  MISSING", `u=${u.toFixed(2)} i=${i} partU=${partU.toFixed(3)} bi=${i - 1} snapCars=${st.cars.length} cell=${cellXY(trainCell(st, i)!)}`);
      }
    }
    const liveCars = applied ? steps[Math.min(applied, n) - 1]?.state.cars.length ?? slideStart.cars.length : slideStart.cars.length;
    if (drawn < liveCars) {
      console.log(
        `  GAP u=${u.toFixed(2)} applied~${applied} drawn=${drawn} live=${liveCars}`,
        `partUs=[${Array.from({ length: carByPart.length }, (_, i) => (u - i * SEG_LAG).toFixed(2)).join(",")}]`,
        `carByPart=[${carByPart.join(",")}]`,
      );
    }
  }
  return steps[n - 1]!.state;
}

let s = initialState(L);
console.log("L2 start", cellXY(s.head), "cols", cols, "rows", L.rows);
// Bottom-right area: rows 12-15, cols 8-11 are roads in grid
for (let y = 12; y <= 15; y++) {
  let row = "";
  for (let x = 0; x < cols; x++) {
    const c = y * cols + x;
    if (L.wall[c]) row += "#";
    else if (L.dot[c]) row += "◉";
    else row += ".";
  }
  console.log(y, row);
}

// Try common swipe sequences toward bottom-right (dirs: 0=N 1=E 2=S 3=W)
// From typical L2 play: explore from start with solver path first
import { solve, fieldClear } from "../lib/snacky/level.ts";
const sol = solve(L, s, 50000, fieldClear);
if (sol.moves >= 0) {
  console.log("\nSolver path len", sol.moves);
  s = initialState(L);
  for (let i = 0; i < sol.path.length; i++) {
    const d = sol.path[i]!;
    const before = cellXY(s.head);
    s = simulateSlide(s, d, `solver swipe ${i + 1} from ${before.x},${before.y}`) ?? s;
  }
}

// Manual: force slides that hit bottom-right corner area (cells ~11,14)-(12,15)
s = initialState(L);
// swipe south/east combos - user said bottom-right turn
for (const [seq, name] of [
  [[2, 1, 2, 3, 2, 1] as number[], "manual bottom probe"],
] as const) {
  s = initialState(L);
  for (let i = 0; i < seq.length; i++) {
    s = simulateSlide(s, seq[i]!, `${name} #${i + 1} dir ${seq[i]}`) ?? s;
    if (cellXY(s.head).y >= 13 && cellXY(s.head).x >= 9) console.log("  at bottom-right zone", cellXY(s.head));
  }
}