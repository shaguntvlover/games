// Builds lib/snacky/levels.json. Roads are one-cell-wide corridors on grass (a maze with loops, no dead ends).
// Every level is solved by BFS, so each one is winnable and carries its optimal swipe count (par).
// Boards block shortcuts and are treated as walls by the solver, so a level never needs coins.
// Run: node scripts/gen-snacky-levels.mjs [count]
import { writeFileSync } from "node:fs";
import { parseLevel, initialState, solve } from "../lib/snacky/level.ts";

const COUNT = Number(process.argv[2]) || 100;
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

function params(n) {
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

function candidate(n, rnd) {
  const { colors, stations, per, mc, mr, loops, boards: boardCount } = params(n);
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

  // Bridge crossings: open all four exits of a few inner maze cells, so a road can pass over another.
  const crossings = [];
  const inner = [];
  for (let j = 1; j < mr - 1; j++) for (let i = 1; i < mc - 1; i++) inner.push([i, j]);
  const bridgeCount = Math.min(3, 1 + Math.floor(n / 30));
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
  const need = 1 + colors * per;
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
  // Deal the colors out to the stations in a random order: station j shows colors j, j+S, j+2S, ...
  const order = [...Array(colors).keys()];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const crates = [];
  for (let j = 0; j < stations; j++) {
    const queue = order.filter((_, idx) => idx % stations === j);
    crates.push([...xy(stops.splice(Math.floor(rnd() * stops.length), 1)[0]), queue]);
  }
  const fruit = [];
  for (let k = 0; k < colors; k++) for (let i = 0; i < per; i++) fruit.push([...xy(take()), k]);

  const grid = [];
  for (let y = 0; y < rows; y++) {
    let row = "";
    for (let x = 0; x < cols; x++) row += wall[y * cols + x] ? "#" : ".";
    grid.push(row);
  }

  // Gates sit on straight corridor cells: exactly two floor neighbours, opposite each other.
  // Never next to a bridge, so the train cannot be stopped in the middle of a crossing.
  const gateCount = Math.min(3, 1 + Math.floor(n / 35));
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

const levels = [];
const t0 = Date.now();
for (let n = 1; n <= COUNT; n++) {
  const { target } = params(n);
  let best = null;
  let bestScore = Infinity;
  for (let round = 0; round < 15 && !best; round++) {
    const rnd = rng(n * 7919 + 101 + round * 31);
    for (let tries = 0; tries < 150; tries++) {
      const data = candidate(n, rnd);
      if (!data) continue;
      const L = parseLevel(data);
      const r = solve(L, initialState(L), 25000);
      if (r.budgetHit || r.moves < 2) continue;
      const score = Math.abs(r.moves - target);
      if (score < bestScore) {
        bestScore = score;
        best = { ...data, par: r.moves };
      }
      if (score === 0) break;
    }
  }
  if (!best) throw new Error(`no level for ${n}`);
  levels.push(best);
  console.log(`level ${n}: ${best.cols}x${best.rows} fruit ${best.fruit.length} par ${best.par} (target ${target})`);
}
writeFileSync(new URL("../lib/snacky/levels.json", import.meta.url), JSON.stringify(levels));
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
