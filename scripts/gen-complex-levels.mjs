// Builds lib/snacky/levels-complex.json: a bigger maze with fewer junctions (for ?maze=complex).
// Builds lib/snacky/levels.json. Roads are one-cell-wide corridors on grass (a maze with loops, no dead ends).
// Every level is solved by BFS, so each one is winnable and carries its optimal swipe count (par).
// Boards block shortcuts and are treated as walls by the solver, so a level never needs coins.
// Run: node scripts/gen-snacky-levels.mjs [count]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseLevel, initialState, solve, stepOnce, fieldClear } from "../lib/snacky/level.ts";

const COUNT = Number(process.argv[2]) || 12;

function junctions(grid) {
  const rows = grid.length;
  const cols = grid[0].length;
  let n = 0;
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    if (grid[y][x] === '#') continue;
    let k = 0;
    for (let d = 0; d < 4; d++) {
      const nx = x + DX[d], ny = y + DY[d];
      if (nx >= 0 && ny >= 0 && nx < cols && ny < rows && grid[ny][nx] !== '#') k++;
    }
    if (k >= 3) n++;
  }
  return n;
}
const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];

function rng(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Distinct crate fruit ids on a level (0..6; golden is not a crate color). */
const CRATE_FRUITS = 7;

function cratePaletteSize(n) {
  if (n < 20) return 5;
  if (n < 45) return 6;
  return 7;
}

// Difficulty ramps over levels 1–60. Each level uses at least 5 of the 7 crate fruit types when possible.
function params(n) {
  const d = (n - 1) / 59; // 0 at level 1, 1 at level 60
  const colors = Math.min(cratePaletteSize(n), CRATE_FRUITS);
  const stations = colors >= 7 ? 3 : 2;
  const queue = colors >= 6 ? 4 : 3;
  return {
    colors,
    stations,
    fruit: 6 + Math.floor(d * 7), // 6 up to 13 fruit on the field at the start
    queue,
    rings: n < 20 ? 1 : n < 45 ? 2 : 3,
    bridges: n < 30 ? 2 : 3,
    gates: n < 20 ? 1 : n < 40 ? 2 : 3,
    junctions: 18 + Math.floor(d * 6),
    mc: 6,
    mr: 8,
    loops: 0.12,
    boards: 4,
    n,
  };
}
function _oldParams(n) {
  // 2 or 3 crate stations. A station shows one color at a time and is replaced by its next color
  // once the current color is fully delivered, so there are always more colors than stations.
  const colors = n <= 10 ? 3 : n <= 40 ? 4 : 5;
  const stations = colors === 5 ? 3 : 2;
  const per = n <= 12 ? 2 : n <= 40 ? 3 : 2;
  const mc = clamp(3 + Math.floor(n / 40), 3, 4); // maze cells across
  const mr = clamp(4 + Math.floor(n / 22), 4, 6); // maze cells down
  const loops = clamp(0.4 - n * 0.002, 0.18, 0.4);
  const boards = Math.min(4, 2 + Math.floor(n / 30));
  const target = Math.round(clamp(3 + n * 0.12, 3, 15));
  return { colors, stations, per, mc, mr, loops, boards, target };
}

// Counts the places along the solution where a wrong swipe would run the train into its own body.
// More of these means more ways to crash by going the wrong way at a fork.
function bodyTraps(L, path) {
  let s = initialState(L);
  let traps = 0;
  for (const d of path) {
    for (let k = 0; k < 4; k++) {
      if (k === d) continue;
      let cur = s;
      for (let guard = 0; guard < 400; guard++) {
        const r = stepOnce(L, cur, k);
        if (r === "body") { traps++; break; }
        if (r === "wall") break;
        cur = r.state;
        if (r.stop) break;
      }
    }
    // Advance along the solution with the same slide rules as the game.
    let cur = s;
    for (let guard = 0; guard < 400; guard++) {
      const r = stepOnce(L, cur, d);
      if (r === "body" || r === "wall") break;
      cur = r.state;
      if (r.stop) break;
    }
    s = cur;
  }
  return traps;
}

// Crate queues per station. Every color 0..colors-1 appears at least once; no adjacent duplicates.
function makeQueues(colors, stations, len, rnd) {
  if (stations * len < colors) return null;
  for (let attempt = 0; attempt < 200; attempt++) {
    const slots = [];
    for (let j = 0; j < stations; j++) for (let i = 0; i < len; i++) slots.push([j, i]);
    for (let i = slots.length - 1; i > 0; i--) {
      const k = Math.floor(rnd() * (i + 1));
      [slots[i], slots[k]] = [slots[k], slots[i]];
    }
    const grid = Array.from({ length: stations }, () => Array(len).fill(-1));
    for (let c = 0; c < colors; c++) {
      const [j, i] = slots[c];
      grid[j][i] = c;
    }
    const queues = [];
    for (let j = 0; j < stations; j++) {
      const q = [];
      for (let i = 0; i < len; i++) {
        let k = grid[j][i];
        if (k < 0) {
          do k = Math.floor(rnd() * colors);
          while (q.length && q[q.length - 1] === k);
        }
        q.push(k);
        grid[j][i] = k;
      }
      queues.push(q);
    }
    if (new Set(queues.flat()).size === colors) return queues;
  }
  return null;
}

function candidate(n, rnd) {
  const { colors, stations, fruit: fruitCount, queue, rings, bridges: bridgeCount, gates: gateCount, mc, mr, loops, boards: boardCount } = params(n);
  const queues = makeQueues(colors, stations, queue, rnd);
  if (!queues) return null;
  const cols = 2 * mc + 1;
  const rows = 2 * mr + 1;
  const wall = new Uint8Array(cols * rows).fill(1);
  const mazeCell = (i, j) => (2 * j + 1) * cols + (2 * i + 1);
  const passage = (i, j, d) => (2 * j + 1 + DY[d]) * cols + (2 * i + 1 + DX[d]);

  // Perfect maze first (recursive backtracker)...
  const seen = new Uint8Array(mc * mr);
  const stack = [[0, 0]];
  seen[0] = 1;
  wall[mazeCell(0, 0)] = 0;
  while (stack.length) {
    const [i, j] = stack[stack.length - 1];
    const options = [];
    for (let d = 0; d < 4; d++) {
      const ni = i + DX[d];
      const nj = j + DY[d];
      if (ni >= 0 && nj >= 0 && ni < mc && nj < mr && !seen[nj * mc + ni]) options.push(d);
    }
    if (!options.length) {
      stack.pop();
      continue;
    }
    const d = options[Math.floor(rnd() * options.length)];
    const ni = i + DX[d];
    const nj = j + DY[d];
    wall[passage(i, j, d)] = 0;
    wall[mazeCell(ni, nj)] = 0;
    seen[nj * mc + ni] = 1;
    stack.push([ni, nj]);
  }

  // ...then knock some extra walls to make loops.
  const closedPassages = [];
  for (let j = 0; j < mr; j++) {
    for (let i = 0; i < mc; i++) {
      for (const d of [1, 2]) {
        const ni = i + DX[d];
        const nj = j + DY[d];
        if (ni >= mc || nj >= mr) continue;
        const p = passage(i, j, d);
        if (!wall[p]) continue;
        if (rnd() < loops) wall[p] = 0;
      }
    }
  }

  // Tight rings: open the four passages around a 2x2 block of maze cells. That makes an 8-cell loop,
  // so the trail runs right beside itself and a wrong turn runs into the body.
  for (let b = 0, tries = 0; b < rings && tries < 200; tries++) {
    const i = 1 + Math.floor(rnd() * (mc - 2));
    const j = 1 + Math.floor(rnd() * (mr - 2));
    wall[passage(i, j, 1)] = 0;
    wall[passage(i, j, 2)] = 0;
    wall[passage(i + 1, j, 2)] = 0;
    wall[passage(i, j + 1, 1)] = 0;
    b++;
  }

  // Bridge crossings: open all four exits of a few inner maze cells, so a road can pass over another.
  const crossings = [];
  const inner = [];
  for (let j = 1; j < mr - 1; j++) for (let i = 1; i < mc - 1; i++) inner.push([i, j]);
  while (crossings.length < bridgeCount && inner.length) {
    const [i, j] = inner.splice(Math.floor(rnd() * inner.length), 1)[0];
    if (crossings.some(([a, b]) => Math.abs(a - i) + Math.abs(b - j) <= 1)) continue;
    for (let d = 0; d < 4; d++) wall[passage(i, j, d)] = 0;
    crossings.push([i, j]);
  }

  // No dead ends: every maze cell gets at least two exits.
  for (let j = 0; j < mr; j++) {
    for (let i = 0; i < mc; i++) {
      let deg = 0;
      const closed = [];
      for (let d = 0; d < 4; d++) {
        const ni = i + DX[d];
        const nj = j + DY[d];
        if (ni < 0 || nj < 0 || ni >= mc || nj >= mr) continue;
        if (wall[passage(i, j, d)]) closed.push(d);
        else deg++;
      }
      if (deg < 2 && closed.length) wall[passage(i, j, closed[Math.floor(rnd() * closed.length)])] = 0;
    }
  }

  const floorAt = (x, y) => x >= 0 && y >= 0 && x < cols && y < rows && !wall[y * cols + x];
  const floorN = (c) => {
    const x = c % cols;
    const y = (c - x) / cols;
    let k = 0;
    for (let d = 0; d < 4; d++) if (floorAt(x + DX[d], y + DY[d])) k++;
    return k;
  };
  const xy = (c) => [c % cols, Math.floor(c / cols)];

  // Boards go on closed passages, so removing one opens a shortcut.
  closedPassages.length = 0;
  for (let j = 0; j < mr; j++) {
    for (let i = 0; i < mc; i++) {
      for (const d of [1, 2]) {
        const ni = i + DX[d];
        const nj = j + DY[d];
        if (ni >= mc || nj >= mr) continue;
        const p = passage(i, j, d);
        if (wall[p]) closedPassages.push(p);
      }
    }
  }
  const boards = [];
  for (let b = 0; b < boardCount && closedPassages.length; b++) {
    boards.push(xy(closedPassages.splice(Math.floor(rnd() * closedPassages.length), 1)[0]));
  }
  const boardSet = new Set(boards.map(([x, y]) => y * cols + x));

  const floor = [];
  for (let c = 0; c < cols * rows; c++) if (!wall[c]) floor.push(c);
  const need = 1 + fruitCount;
  if (floor.length < need + 6) return null;

  // Crate stations sit on the grass where a slide naturally stops: the end of a straight run,
  // or right beside a junction (junctions have dots, so the train stops there and can swipe at the crate).
  const stops = [];
  for (let c = 0; c < cols * rows; c++) {
    if (!wall[c] || boardSet.has(c)) continue;
    const [x, y] = xy(c);
    for (let d = 0; d < 4; d++) {
      const fx = x - DX[d];
      const fy = y - DY[d];
      if (!floorAt(fx, fy) || boardSet.has(fy * cols + fx)) continue;
      const endOfRun = floorAt(fx - DX[d], fy - DY[d]);
      if (endOfRun || floorN(fy * cols + fx) >= 3) {
        stops.push(c);
        break;
      }
    }
  }
  if (stops.length < stations) return null;

  const bridges = crossings.map(([i, j]) => [...xy(mazeCell(i, j)), rnd() < 0.5 ? 0 : 1]);
  const bridgeSet = new Set(bridges.map(([x, y]) => y * cols + x));
  const nearBridge = (c) => {
    const [x, y] = xy(c);
    return [0, 1, 2, 3].some((d) => bridgeSet.has((y + DY[d]) * cols + x + DX[d]));
  };
  const pool = floor.filter((c) => !boardSet.has(c) && !bridgeSet.has(c));
  const take = () => pool.splice(Math.floor(rnd() * pool.length), 1)[0];
  const start = take();
  // Each station gets a queue of crates. A color can come back later in the same queue or another one.
  const crates = [];
  for (let j = 0; j < stations; j++) {
    crates.push([...xy(stops.splice(Math.floor(rnd() * stops.length), 1)[0]), queues[j]]);
  }
  const fruit = [];
  for (let i = 0; i < fruitCount; i++) fruit.push([...xy(take()), i % colors]);

  const grid = [];
  for (let y = 0; y < rows; y++) {
    let row = "";
    for (let x = 0; x < cols; x++) row += wall[y * cols + x] ? "#" : ".";
    grid.push(row);
  }

  // Gates sit on straight corridor cells: exactly two floor neighbours, opposite each other.
  // Never next to a bridge, so the train cannot be stopped in the middle of a crossing.
  const gates = [];
  for (let i = 0; i < gateCount; i++) {
    const cand = pool.filter((c) => {
      if (floorN(c) !== 2 || nearBridge(c)) return false;
      const [x, y] = xy(c);
      return (floorAt(x + 1, y) && floorAt(x - 1, y)) || (floorAt(x, y + 1) && floorAt(x, y - 1));
    });
    if (!cand.length) break;
    const c = cand[Math.floor(rnd() * cand.length)];
    pool.splice(pool.indexOf(c), 1);
    const [x, y] = xy(c);
    const horiz = floorAt(x + 1, y) && floorAt(x - 1, y);
    const dir = horiz ? (rnd() < 0.5 ? 1 : 3) : rnd() < 0.5 ? 0 : 2;
    gates.push([x, y, dir]);
  }

  return { cols, rows, grid, start: xy(start), fruit, crates, bridges, gates, boards, par: 0 };
}

const existing = JSON.parse(readFileSync(new URL("../lib/snacky/levels-complex.json", import.meta.url), "utf8"));
// Progress is saved after every level, so a killed run picks up where it stopped.
const PARTIAL = "/tmp/complex_partial.json";
const keepL1 = process.argv.includes("--keep-level-1");
const levels = existsSync(PARTIAL) ? JSON.parse(readFileSync(PARTIAL, "utf8")) : keepL1 ? [existing[0]] : [];
console.log(`starting from level ${levels.length + 1}${keepL1 ? `, level 1 kept (par ${existing[0].par})` : ""}`);
// Worker mode: `node gen-complex-levels.mjs 60 --only 44,52` builds just those levels and saves each one to
// /tmp/complex_level_N.json, so several workers can run side by side. No previous level is needed there.
const only = process.argv[3] === "--only" ? process.argv[4].split(",").map(Number) : null;
let prevPar = only || levels.length === 0 ? 0 : levels[levels.length - 1].par;
const t0 = Date.now();
const todo = only ?? Array.from({ length: Math.max(0, COUNT - levels.length) }, (_, i) => levels.length + 1 + i);
for (const n of todo) {
  // Each level asks for a longer solution than the one before (22 up to about 38 swipes), on top of the
  // extra fruit, colors, rings, bridges and gates that params() adds.
  const want = 22 + ((n - 1) / 59) * 16;
  const { junctions: junctionCap } = params(n);
  let best = null;
  let bestScore = Infinity;
  for (let round = 0; round < 40 && !best; round++) {
    const slack = Math.floor(round / 10); // widen the band a little if nothing fits
    const lo = Math.max(Math.round(want) - 2, prevPar - 1) - slack;
    const hi = Math.max(Math.round(want) + 3, lo + 3 + slack) + slack;
    const rnd = rng(n * 7919 + 101 + round * 31);
    for (let tries = 0; tries < 80; tries++) {
      const data = candidate(n, rnd);
      if (!data) continue;
      const L = parseLevel(data);
      const r = solve(L, initialState(L), 70000, fieldClear);
      if (r.budgetHit || r.moves < 2) continue;
      if (junctions(data.grid) > junctionCap) continue;
      if (r.moves < lo || r.moves > hi) continue;
      // Prefer the level closest to the swipe count we want, and with the most body traps.
      const traps = bodyTraps(L, r.path);
      const score = -traps * 100 + Math.abs(r.moves - want);
      if (score < bestScore) {
        bestScore = score;
        best = { ...data, par: r.moves };
      }
    }
  }
  if (!best) throw new Error(`no complex level for ${n}`);
  if (only) {
    writeFileSync(`/tmp/complex_level_${n}.json`, JSON.stringify(best));
    console.log(`complex level ${n}: fruit ${best.fruit.length} par ${best.par}`);
    continue;
  }
  levels.push(best);
  prevPar = best.par;
  writeFileSync(PARTIAL, JSON.stringify(levels));
  console.log(`complex level ${n}: fruit ${best.fruit.length} par ${best.par} junctions ${junctions(best.grid)} gates ${best.gates.length} bridges ${best.bridges.length}`);
}
if (!only) writeFileSync(new URL("../lib/snacky/levels-complex.json", import.meta.url), JSON.stringify(levels));
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
