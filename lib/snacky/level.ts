// Snacky Dash rules as pure functions. No DOM, so the level generator can run in Node.
//
// Rules:
// - A swipe slides the head one cell at a time until something stops it: a wall, the board edge,
//   a closed gate, a crate, or a dot. Dots sit on junctions so the player can pick a new route there.
// - A level has 2 or 3 crate stations on the grass beside the road. Each station shows one color at a time.
//   A train that stops on a road cell beside a crate unloads every car of its color, from any side.
//   Once that color is completely
//   delivered, the crate is replaced by the station's next color (or the station empties).
// - Running into the train's own body is a crash. A swipe that would do that is not a legal move.
//   Exception: on a bridge, travel along the deck goes over and travel across it goes under.
//   Only two parts of the train on the same level collide.
// - Gates highlight a prefered direction but allow the cross-axis both ways at junctions (straight or turn).
//   Moving with the arrow flips the gate for the return trip along that axis.
// - Fruit is picked up on the way and joins the END of the train.
// - Win: no fruit on the board and an empty train.

import { FRUIT_COUNT, GOLDEN_DELIVERY_SLOTS, GOLDEN_FRUIT } from "./fruits";

export const DX = [0, 1, 0, -1];
export const DY = [-1, 0, 1, 0];
export const OPP = [2, 3, 0, 1];

export interface LevelData {
  cols: number;
  rows: number;
  /** One string per row. '#' is grass (a wall), anything else is road. */
  grid: string[];
  start: [number, number];
  /** [x, y, colorIndex] */
  fruit: [number, number, number][];
  /** Crate stations: [x, y, colors in the order the station shows them]. */
  crates: [number, number, number[]][];
  /**
   * [x, y, overAxis] crossings. Travel along overAxis (0 = east/west, 1 = north/south) goes over the deck.
   * Travel along the other axis goes under it. Only two parts on the same level collide.
   */
  bridges?: [number, number, number][];
  /** [x, y, openDir] where openDir is 0 N, 1 E, 2 S, 3 W. */
  gates?: [number, number, number][];
  /** [x, y] road cells blocked by boards. Coins remove a board. The solver treats them as walls. */
  boards?: [number, number][];
  /** Fewest swipes that solve it, without coins. */
  par: number;
}

export interface Level {
  cols: number;
  rows: number;
  wall: Uint8Array;
  fruitIdx: Int16Array; // cell -> fruit index, or -1
  fruitColor: number[]; // fruit index -> color
  crateAt: Int8Array; // cell -> station index, or -1
  stationCell: number[]; // station index -> cell
  stationColors: number[][]; // station index -> colors, shown one after another
  bridge: Int8Array; // cell -> over axis (0 east/west, 1 north/south), or -1
  gateAt: Int8Array; // cell -> gate index, or -1
  gateDir: number[]; // gate index -> open direction at the start
  board: Uint8Array; // 1 = road cell blocked by boards
  dot: Uint8Array; // 1 = junction where a slide stops
  /** Fruit a crate of each color takes before it is full and replaced. Defaults to the level's fruit of that color. */
  capacity: number[];
  start: number;
  par: number;
}

export interface State {
  head: number;
  /** body[i] is the cell of car i. body.length === cars.length. body[0] sits right behind the head. */
  body: number[];
  cars: number[];
  /** Bit i set = fruit i is still on the board. */
  mask: number;
  /** Bit i set = gate i has flipped an odd number of times. */
  gf: number;
  /** Station progress: 3 bits per station, the index of the color it currently shows. */
  sq: number;
  /** Fruit delivered into each station's current crate: 4 bits per station. */
  dl: number;
}

function openDegree(L: Level, x: number, y: number, open: (x: number, y: number) => boolean): number {
  let k = 0;
  for (let d = 0; d < 4; d++) if (open(x + DX[d], y + DY[d])) k++;
  return k;
}

/** Junction dots only (3+ open exits). Corners and straights never get dots — crate markers are drawn separately. */
export function computeDots(L: Level) {
  const { cols, rows, wall, board, bridge, dot } = L;
  const open = (x: number, y: number) => x >= 0 && y >= 0 && x < cols && y < rows && !wall[y * cols + x] && !board[y * cols + x];
  dot.fill(0);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const c = y * cols + x;
      if (wall[c] || board[c] || bridge[c] >= 0) continue;
      if (openDegree(L, x, y, open) >= 3) dot[c] = 1;
    }
  }
}

/** Fruit one crate holds. A crate is replaced once it has this many. */
export const CRATE_FILL = 9;

export function parseLevel(d: LevelData): Level {
  const { cols, rows } = d;
  const n = cols * rows;
  const wall = new Uint8Array(n);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) wall[y * cols + x] = d.grid[y][x] === "#" ? 1 : 0;
  const fruitIdx = new Int16Array(n).fill(-1);
  const fruitColor: number[] = [];
  d.fruit.forEach(([x, y, k], i) => {
    fruitIdx[y * cols + x] = i;
    fruitColor.push(k);
  });
  const crateAt = new Int8Array(n).fill(-1);
  const stationCell: number[] = [];
  const stationColors: number[][] = [];
  d.crates.forEach(([x, y, colors], i) => {
    crateAt[y * cols + x] = i;
    stationCell.push(y * cols + x);
    stationColors.push(colors);
  });
  const bridge = new Int8Array(n).fill(-1);
  // Every bridge deck runs north-south. A train going north or south rides over it; east or west, it passes under.
  for (const [x, y] of d.bridges ?? []) bridge[y * cols + x] = 1;
  const gateAt = new Int8Array(n).fill(-1);
  const gateDir: number[] = [];
  (d.gates ?? []).forEach(([x, y, dir], i) => {
    gateAt[y * cols + x] = i;
    gateDir.push(dir);
  });
  const board = new Uint8Array(n);
  for (const [x, y] of d.boards ?? []) board[y * cols + x] = 1;
  const capacity: number[] = Array(FRUIT_COUNT).fill(0);
  for (const k of fruitColor) capacity[k]++;
  const L: Level = {
    cols,
    rows,
    wall,
    fruitIdx,
    fruitColor,
    crateAt,
    stationCell,
    stationColors,
    bridge,
    gateAt,
    gateDir,
    board,
    dot: new Uint8Array(n),
    capacity,
    start: d.start[1] * cols + d.start[0],
    par: d.par,
  };
  computeDots(L);
  return L;
}

export function initialState(L: Level): State {
  return { head: L.start, body: [], cars: [], mask: (1 << L.fruitColor.length) - 1, gf: 0, sq: 0, dl: 0 };
}

export function isWon(s: State) {
  return s.mask === 0 && s.cars.length === 0;
}

/** The color a station shows right now, or -1 when it has finished all of its colors. */
export function activeColor(L: Level, s: State, station: number) {
  const idx = (s.sq >> (3 * station)) & 7;
  const colors = L.stationColors[station];
  return idx < colors.length ? colors[idx] : -1;
}

export interface StepResult {
  state: State;
  /** The head changed cells this step. False when it was stopped by a crate. */
  moved: boolean;
  /** The slide ends after this step (crate, dot, or the level is won). */
  stop: boolean;
  /** Color eaten this step, or -1. */
  ate: number;
  /** Cars unloaded this step. */
  delivered: number;
  /** Color of the crate that stopped the head, or -1. */
  crate: number;
  /** Cell of that crate, or -1. */
  crateCell: number;
  /** The crate was completed and replaced by the station's next color. */
  replaced: boolean;
}

/** 'wall' = the slide must stop here (also a gate that is closed to this direction). 'body' = a crash. */
export type Move = StepResult | "wall" | "body";

/** Station index of a crate (still in play) on a side of this road cell, or -1. */
export function crateBeside(L: Level, s: State, cell: number): number {
  const { cols, rows } = L;
  const cx = cell % cols;
  const cy = Math.floor(cell / cols);
  for (let d = 0; d < 4; d++) {
    const x = cx + DX[d];
    const y = cy + DY[d];
    if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
    const station = L.crateAt[y * cols + x];
    if (station >= 0 && activeColor(L, s, station) >= 0) return station;
  }
  return -1;
}

interface Dock {
  state: State;
  crate: number;
  crateCell: number;
  delivered: number;
  replaced: boolean;
}

/**
 * A crate unloads when the train stops on a road cell beside it, from any side. Every car of the
 * crate's active color is unloaded. A train with no matching cars simply drives past.
 */
function dockBeside(L: Level, s: State, cell: number): Dock | null {
  const { cols, rows } = L;
  const cx = cell % cols;
  const cy = Math.floor(cell / cols);
  for (let d = 0; d < 4; d++) {
    const x = cx + DX[d];
    const y = cy + DY[d];
    if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
    const crate = y * cols + x;
    const station = L.crateAt[crate];
    if (station < 0) continue;
    const color = activeColor(L, s, station);
    const golden = s.cars.filter((c) => c === GOLDEN_FRUIT).length;
    const match = color >= 0 ? s.cars.filter((c) => c === color).length : 0;
    if (color < 0 || (match === 0 && golden === 0)) continue;
    // Unloaded cars are removed on the spot. The cars behind them move up to close the gap, so the train
    // stays one connected trail and simply gets shorter at the tail.
    const delivered = match + golden * GOLDEN_DELIVERY_SLOTS;
    const cars = s.cars.filter((c) => c !== color && c !== GOLDEN_FRUIT);
    const body = s.body.slice(0, cars.length);
    // Count is kept per station, so a color can appear in several crates (even the same station's queue).
    const shift = 4 * station;
    const cnt = Math.min(15, ((s.dl >> shift) & 15) + delivered);
    // The crate is replaced once it is full, and the next crate in the station's queue starts from 0.
    const replaced = cnt >= CRATE_FILL;
    let sq = s.sq;
    if (replaced) sq += 1 << (3 * station);
    const dl = (s.dl & ~(15 << shift)) | ((replaced ? 0 : cnt) << shift);
    return {
      state: { head: s.head, body, cars, mask: s.mask, gf: s.gf, sq, dl },
      crate: color,
      crateCell: crate,
      delivered,
      replaced,
    };
  }
  return null;
}

/** Gate tile: along the arrow, or either direction across it (both sides of the chevron). Opposite the arrow stays closed. */
export function gatePassAllowed(moveDir: number, openDir: number): boolean {
  if (moveDir === openDir) return true;
  return moveDir === (openDir + 1) % 4 || moveDir === (openDir + 3) % 4;
}

/** Slides end only on junction dots (never on 2-exit bends or crate lanes). */
export function isStop(L: Level, s: State, cell: number) {
  if (L.wall[cell] || L.board[cell] || s.head !== cell) return false;
  if (L.bridge[cell] >= 0 || L.dot[cell] !== 1) return false;
  const { cols, rows } = L;
  const x = cell % cols;
  const y = Math.floor(cell / cols);
  const open = (nx: number, ny: number) => nx >= 0 && ny >= 0 && nx < cols && ny < rows && !L.wall[ny * cols + nx] && !L.board[ny * cols + nx];
  return openDegree(L, x, y, open) >= 3;
}

/** Directions the head can leave `cell` from, excluding the way it entered (`backDir`). */
export function passableDirs(L: Level, s: State, cell: number, backDir: number): number[] {
  const { cols, rows } = L;
  const out: number[] = [];
  for (let d = 0; d < 4; d++) {
    if (d === backDir) continue;
    // A grade-separated crossing has only the straight-through exit.
    if (L.bridge[cell] >= 0 && d !== (backDir + 2) % 4) continue;
    const x = (cell % cols) + DX[d];
    const y = Math.floor(cell / cols) + DY[d];
    if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
    const next = y * cols + x;
    if (L.wall[next] || L.board[next]) continue;
    if (s.body.length > 0 && s.body[0] === next) continue;
    const g = L.gateAt[next];
    if (g >= 0) {
      const open = (L.gateDir[g] + ((s.gf >> g) & 1) * 2) % 4;
      if (!gatePassAllowed(d, open)) continue;
    }
    const fi = L.fruitIdx[next];
    const grow = fi >= 0 && (s.mask & (1 << fi)) !== 0;
    const n = s.body.length;
    const dAxis = d % 2 === 1 ? 0 : 1;
    let blocked = false;
    for (let i = 0; i < n; i++) {
      if (s.body[i] !== next || (i === n - 1 && !grow)) continue;
      if (L.bridge[next] < 0) {
        blocked = true;
        break;
      }
      const prev = i === 0 ? cell : s.body[i - 1];
      const segAxis = Math.floor(prev / cols) === Math.floor(next / cols) ? 0 : 1;
      if (segAxis === dAxis) {
        blocked = true;
        break;
      }
    }
    if (!blocked) out.push(d);
  }
  return out;
}

/**
 * After the head enters `cell` along `enterDir`, decide whether the slide should end.
 * Dead ends, junction dots (2+ forward exits), and wins stop; forced corners do not.
 */
function shouldStopAfterStep(L: Level, s: State, cell: number, enterDir: number): boolean {
  if (isWon(s)) return true;
  if (L.bridge[cell] >= 0) return false;
  const back = (enterDir + 2) % 4;
  const exits = passableDirs(L, s, cell, back);
  if (exits.length === 0) return true;
  if (exits.length === 1) return false;
  return L.dot[cell] === 1;
}

export function copyState(s: State): State {
  return { head: s.head, body: [...s.body], cars: [...s.cars], mask: s.mask, gf: s.gf, sq: s.sq, dl: s.dl };
}

export function isRoad(L: Level, cell: number): boolean {
  return cell >= 0 && cell < L.wall.length && L.wall[cell] === 0 && L.board[cell] === 0;
}

export function manhattanCell(a: number, b: number, cols: number): number {
  const ca = a % cols;
  const cb = b % cols;
  const ra = Math.floor(a / cols);
  const rb = Math.floor(b / cols);
  return Math.abs(ca - cb) + Math.abs(ra - rb);
}

/** Road tile that joins two cells one step apart around a corner (manhattan 2), or null. */
export function roadCornerBetween(L: Level, a: number, b: number): number | null {
  const cols = L.cols;
  if (manhattanCell(a, b, cols) !== 2) return null;
  const ca = a % cols;
  const cb = b % cols;
  const ra = Math.floor(a / cols);
  const rb = Math.floor(b / cols);
  for (const c of [rb * cols + ca, ra * cols + cb]) {
    if (!isRoad(L, c)) continue;
    if (manhattanCell(a, c, cols) === 1 && manhattanCell(c, b, cols) === 1) return c;
  }
  return null;
}

/** Every train segment must sit on a road tile; body chain must be rook-adjacent. */
export function assertTrainOnRoad(L: Level, s: State): void {
  if (!isRoad(L, s.head)) throw new Error(`head off road: cell ${s.head}`);
  const cols = L.cols;
  let prev = s.head;
  for (let i = 0; i < s.body.length; i++) {
    const c = s.body[i]!;
    if (!isRoad(L, c)) throw new Error(`body[${i}] off road: cell ${c}`);
    if (manhattanCell(prev, c, cols) !== 1) {
      throw new Error(`body[${i}] not adjacent to previous part: ${prev} -> ${c}`);
    }
    prev = c;
  }
}

/** One cell of movement in direction d. */
export function stepOnce(L: Level, s: State, d: number): Move {
  const { cols, rows } = L;
  const x = (s.head % cols) + DX[d];
  const y = Math.floor(s.head / cols) + DY[d];
  if (x < 0 || y < 0 || x >= cols || y >= rows) return "wall";
  const next = y * cols + x;

  // Crates sit on wall cells, so the head never enters one. See dockBeside for how they unload.
  if (L.wall[next] || L.board[next]) return "wall";

  // The train can't turn back onto the cell it just came from. The swipe is ignored, not a crash.
  if (s.body.length > 0 && s.body[0] === next) return "wall";

  // Gate: only passes in its open direction.
  let gf = s.gf;
  const g = L.gateAt[next];
  if (g >= 0) {
    const open = (L.gateDir[g] + ((s.gf >> g) & 1) * 2) % 4;
    if (!gatePassAllowed(d, open)) return "wall";
    if (d === open) gf ^= 1 << g;
  }

  const fi = L.fruitIdx[next];
  const grow = fi >= 0 && (s.mask & (1 << fi)) !== 0;
  const n = s.body.length;
  const dAxis = d % 2 === 1 ? 0 : 1; // 0 = east/west, 1 = north/south
  for (let i = 0; i < n; i++) {
    // The tail cell empties this step unless we are growing.
    if (s.body[i] !== next || (i === n - 1 && !grow)) continue;
    if (L.bridge[next] < 0) return "body";
    // On a bridge, only a part travelling the same way (same level) is a collision.
    const prev = i === 0 ? s.head : s.body[i - 1];
    const segAxis = Math.floor(prev / cols) === Math.floor(next / cols) ? 0 : 1;
    if (segAxis === dAxis) return "body";
  }

  let body = [s.head, ...s.body];
  let cars = s.cars;
  let mask = s.mask;
  let ate = -1;
  if (grow) {
    // New fruit joins the END of the train. The tail does not advance this step.
    ate = L.fruitColor[fi];
    cars = [...cars, ate];
    mask &= ~(1 << fi);
  } else {
    body = body.slice(0, -1);
  }

  const state: State = { head: next, body, cars, mask, gf, sq: s.sq, dl: s.dl };
  // A crossing is transit-only; docking must happen on an ordinary road.
  const dock = L.bridge[next] >= 0 ? null : dockBeside(L, state, next);
  if (dock) {
    return {
      state: dock.state,
      moved: true,
      stop: true,
      ate,
      delivered: dock.delivered,
      crate: dock.crate,
      crateCell: dock.crateCell,
      replaced: dock.replaced,
    };
  }
  return {
    state,
    moved: true,
    stop: shouldStopAfterStep(L, state, next, d),
    ate,
    delivered: 0,
    crate: -1,
    crateCell: -1,
    replaced: false,
  };
}

export type SlideTrace =
  | { ok: true; steps: StepResult[]; dirs: number[]; final: State; stopped: boolean }
  | { ok: false; kind: "body" | "none" };

/**
 * Trace a full swipe: auto-turns at 1-exit corners, stops at junction dots, crates, dead ends, or walls.
 */
export function slideWithTrace(L: Level, s: State, d: number): SlideTrace {
  let cur = s;
  let dir = d;
  const steps: StepResult[] = [];
  const dirs: number[] = [];
  let moved = false;
  for (let guard = 0; guard < 400; guard++) {
    const r = stepOnce(L, cur, dir);
    if (r === "body") return { ok: false, kind: "body" };
    if (r === "wall") {
      if (!moved || L.bridge[cur.head] >= 0) return { ok: false, kind: "none" };
      break;
    }
    dirs.push(dir);
    steps.push(r);
    cur = r.state;
    assertTrainOnRoad(L, cur);
    if (r.moved || r.delivered > 0) moved = true;
    if (r.stop) return { ok: true, steps, dirs, final: cur, stopped: true };
    if (L.bridge[cur.head] >= 0) {
      // Continue on the incoming axis. Never stop or auto-turn at a crossing.
      continue;
    }
    const back = (dir + 2) % 4;
    const exits = passableDirs(L, cur, cur.head, back);
    if (exits.length === 0) return { ok: true, steps, dirs, final: cur, stopped: true };
    if (exits.length >= 2) {
      // Choice point without auto-turn — never advance past without an explicit swipe.
      return { ok: true, steps, dirs, final: cur, stopped: true };
    }
    dir = exits[0]!;
  }
  return moved ? { ok: true, steps, dirs, final: cur, stopped: true } : { ok: false, kind: "none" };
}

/**
 * Full swipe in direction d. The head slides until a wall, crate, gate, or dot stops it.
 * Returns null when the swipe runs into the train's own body (a crash) or nothing changes.
 */
export function slide(L: Level, s: State, d: number): State | null {
  const t = slideWithTrace(L, s, d);
  if (!t.ok) return null;
  return t.final;
}

function key(s: State) {
  return `${s.head}|${s.body.join(",")}|${s.cars.join(",")}|${s.mask}|${s.gf}|${s.sq}`;
}

export interface SolveResult {
  /** Fewest swipes, or -1 when none was found. */
  moves: number;
  path: number[];
  /** True when the search ran out of budget before covering every reachable state. */
  budgetHit: boolean;
  visited: number;
}

/** The field is clear: every fruit has been eaten. Cars may still be on the train, and refill takes over. */
export function fieldClear(s: State) {
  return s.mask === 0;
}

/** Breadth-first search over swipes. Gives the optimal swipe count when it finds one. */
export function solve(L: Level, from: State, budget = 200000, goal: (s: State) => boolean = isWon): SolveResult {
  if (goal(from)) return { moves: 0, path: [], budgetHit: false, visited: 1 };
  const seen = new Set<string>([key(from)]);
  type Node = { s: State; parent: number; d: number };
  const nodes: Node[] = [{ s: from, parent: -1, d: -1 }];
  for (let qi = 0; qi < nodes.length; qi++) {
    const cur = nodes[qi];
    for (let d = 0; d < 4; d++) {
      const ns = slide(L, cur.s, d);
      if (!ns) continue;
      const k = key(ns);
      if (seen.has(k)) continue;
      seen.add(k);
      nodes.push({ s: ns, parent: qi, d });
      if (goal(ns)) {
        const path: number[] = [];
        for (let i = nodes.length - 1; nodes[i].parent >= 0; i = nodes[i].parent) path.push(nodes[i].d);
        path.reverse();
        return { moves: path.length, path, budgetHit: false, visited: seen.size };
      }
      if (seen.size > budget) return { moves: -1, path: [], budgetHit: true, visited: seen.size };
    }
  }
  return { moves: -1, path: [], budgetHit: false, visited: seen.size };
}
