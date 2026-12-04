// Snacky Dash: a purple train slides through a hedge maze and eats colored fruit.
// Swipe to slide the train until a wall or a crate stops it. Each crate unloads the cars of its color.
// Bite your own train and the level restarts at once. No lives, no timers, no ads.

import {
  FRUIT_COUNT,
  GOLDEN_COIN_BONUS,
  GOLDEN_DELIVERY_SLOTS,
  GOLDEN_FRUIT,
  PALETTE,
  fruitUsesShine,
  isDeadEndSpur,
} from "./fruits";
import { haptic } from "./haptics";

const CATALOG_LABELS = [
  "Carrot",
  "Blueberry",
  "Red apple",
  "Green apple",
  "Grapes",
  "Banana",
  "Watermelon",
  "Golden ★",
];
import { levelBadge, pickPraise } from "./juice";
import {
  parseLevel,
  initialState,
  stepOnce,
  slideWithTrace,
  copyState,
  crateBeside,
  activeColor,
  computeDots,
  CRATE_FILL,
  DX,
  DY,
  type Level,
  type LevelData,
  type State,
  type StepResult,
  assertTrainOnRoad,
  roadCornerBetween,
} from "./level";
import levelData from "./levels.json";
import complexData from "./levels-complex.json";
import { readRenderDebugFlags, type RenderDebugFlags } from "./render-debug-flags";
import {
  RenderDiagnostics,
  type TrainDrawPlanSnapshot,
} from "./render-diagnostics";
import {
  type VisualTrainFrame,
  extractArcSegment,
  polylineCumulative,
  polylineLength,
  sampleArc,
  splitPolylineByFlag,
} from "./visual-train-frame";

export type Phase = "menu" | "playing" | "paused" | "crashed" | "complete";
type Internal = Phase | "crashing";

export interface Summary {
  level: number;
  eaten: number;
  total: number;
  delivered: number;
  crashes: number;
  stars: number;
  /** The level failed because the train had no move left (not because it hit itself). */
  stuck: boolean;
  /** Crates filled and fruit eaten since the last payout, so a level resumed after a tail snip never pays twice. */
  newCrates: number;
  newEaten: number;
}

/** Everything an undo puts back: the train, the fruit on the field, the counters, and the crash count. */
interface UndoSnap {
  s: State;
  prevPath: number[];
  eaten: number;
  delivered: number;
  crashes: number;
  appear: number[];
  fruitIdx: number[];
  fruitColor: number[];
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  color: string;
  size: number;
  text?: string;
}

const STANDARD_LEVELS = levelData as unknown as LevelData[];
const COMPLEX_LEVELS = complexData as unknown as LevelData[];
/** The level set in use. The complex set is the main game; ?maze=standard switches to the original 100 levels. */
let LEVELS = COMPLEX_LEVELS;
export const LEVEL_COUNT = COMPLEX_LEVELS.length;
export function useMaze(name: "standard" | "complex") {
  LEVELS = name === "complex" ? COMPLEX_LEVELS : STANDARD_LEVELS;
}
/** Coins to remove one board. */
export const BOARD_COST = 100;
/** Fruit one crate holds. A level ends when every crate is full. */
export const CRATE_CAP = CRATE_FILL;

/** Radius of a fruit as a fraction of a cell. The snake's body is exactly this wide. */
const FRUIT_RADIUS = 0.34;

/** Magnet booster: how long it lasts, and how far from the head it reaches, in cells. */
export const MAGNET_SECONDS = 5;
export const MAGNET_RADIUS = 3.5;

/** The last cell before a stop takes this many times as long, so the train slows down onto it. */
const STOP_SLOW = 1.4;
const SEG_LAG = 0.11;
/** Apply discrete slide step (pickup, mask) once animation passes this fraction of the segment. */
// Apply gameplay growth at the animated cell arrival.
const SLIDE_STEP_APPLY = 1;
const SETTLE_DURATION = 0.22;
const IMPACT_SQUASH = 0.11;
/** A regeneration adds at least this many fruit, and a level starts with at least this many on the field. */
const MIN_FIELD_FRUIT = 10;
/** Each refill batch includes at least this many colors the active crates still need (up to 5). */
const MIN_URGENT_FIELD_FRUIT = 4;
const MAX_URGENT_FIELD_FRUIT = 5;

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const FONT = '"Montserrat", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

function popcount(v: number) {
  let n = 0;
  while (v) {
    n += v & 1;
    v >>>= 1;
  }
  return n;
}

export class SnackyEngine {
  private ctx: CanvasRenderingContext2D;
  private W = 400;
  private H = 700;
  private dpr = 1;
  private cs = 40;
  private ox = 0;
  private oy = 0;
  private safeTop = 0; // iPhone notch / status bar height in CSS px

  private n = 1;
  private L: Level;
  private s: State;
  private total = 0;
  private prevPath: number[] = [];
  private dir = 1;
  private sliding = false;
  private queued = -1;
  private acc = 0;
  /** How long the animation of the last move takes, and whether it eases out (a move onto a stop). */
  private moveDur = 0.2;
  private moveEase = false;
  /** The move onto a stop has happened, and the train is still animating the last bit before it rests. */
  private stopping = false;
  /** Pre-traced waypoint slide (logic runs up front; animation follows the path). */
  private slideStart: State | null = null;
  private slideSteps: StepResult[] = [];
  private slideDirs: number[] = [];
  private slideCells: number[] = [];
  private slideEndsStop = false;
  /** Discrete steps already applied to this.s while the slide animation is playing. */
  private slideApplied = 0;
  private slideDebugLast = "";
  private renderDebugLast = "";
  /** Bumped each slide so acc=0 cache never leaks across swipes. */
  private slideSeq = 0;
  private renderDiag = new RenderDiagnostics();
  private renderFrame = 0;
  private lastSteer = -1;
  private renderFlags: RenderDebugFlags = readRenderDebugFlags();
  /** One immutable visual geometry snapshot per rendered frame (shared by under/over/diag). */
  private visualFrame: VisualTrainFrame | null = null;
  private visualFrameKey = "";
  /** Contiguous tail→head centres actually travelled this swipe (updated on slide start / step apply). */
  private travelRoute: { x: number; y: number }[] = [];
  private lastDrawPlan: {
    pass: "under" | "over";
    plan: ReturnType<typeof SnackyEngine.prototype.planTrainDraw>;
  } | null = null;
  /** The train came to rest with every direction blocked. */
  private stuck = false;
  /** Seconds left of a crate wobbling after fruit lands in it. */
  private crateShake = new Map<number, number>();
  private phase: Internal = "menu";
  private eaten = 0;
  private delivered = 0;
  /** Crates and fruit already paid out to the player. */
  private paidCrates = 0;
  private paidEaten = 0;
  /** Snapshots taken at rest, one per swipe. Undo pops the latest. Cleared when undo would be an exploit. */
  private undoStack: UndoSnap[] = [];
  private undoListener: ((n: number) => void) | null = null;
  /** Seconds of magnet left. While above 0, fruit near the head flies to its crate. */
  private magnetT = 0;
  private magnetShown = 0;
  private magnetListener: ((secondsLeft: number) => void) | null = null;
  /** Fruit in flight to a crate. The delivery already counted, so this is only the animation. t < 0 means waiting its turn. */
  private flying: { from: number; to: number; k: number; t: number }[] = [];
  /** Where the head is drawn this frame, so the magnet ring follows it while it slides. */
  private headPos = { x: 0, y: 0 };
  private crashes = 0;
  private t = 0;
  private crashT = 0;
  private shake = 0;
  private banner = 0;
  private particles: Particle[] = [];
  /** Crates that just finished and are fading away. */
  private leaving: { cell: number; k: number; count: number; t: number }[] = [];
  /** Seconds since each station's current crate appeared. Negative = waiting for the old crate to leave. */
  private appear: number[] = [];
  private raf = 0;
  private last = 0;
  private running = false;
  private audio: AudioContext | null = null;
  private muted = false;
  private coins = 0;
  private settleT = 0;
  private unloadVisual: { pts: { x: number; y: number }[]; oldCars: number[]; elapsed: number; crateCell: number } | null = null;
  private quickUnload: { x: number; y: number; tx: number; ty: number; color: number; elapsed: number }[] = [];
  private impactSquash = 0;
  private carPulse: number[] = [];
  /** Fruit index -> pop-in timer (negative = waiting to appear). */
  private fruitPop = new Map<number, number>();
  /** Gate index -> flip wobble seconds left. */
  private gateFlip = new Map<number, number>();
  private onBonusCoins: ((n: number) => void) | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private onPhase: (phase: Phase, s: Summary) => void,
  ) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D not supported");
    this.ctx = ctx;
    this.L = parseLevel(LEVELS[0]);
    this.s = initialState(this.L);
  }

  // ---------- lifecycle ----------
  mount() {
    if (typeof window !== "undefined") {
      const w = window as unknown as Record<string, unknown>;
      w.snackyExportRenderDiagnostics = () => this.exportRenderDiagnostics();
      w.snackyClearRenderDiagnostics = () => this.clearRenderDiagnostics();
      w.snackyPlanTrainDrawForTest = (pass: "under" | "over") => this.planTrainDrawForTest(pass);
      w.snackySteer = (d: number) => this.steer(d);
      document.body.dataset.snackyEngineReady = "1";
    }
    this.running = true;
    this.last = performance.now();
    const loop = (now: number) => {
      if (!this.running) return;
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      this.update(dt);
      this.render();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  destroy() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.audio?.close().catch(() => {});
  }

  resize(w: number, h: number, dpr: number) {
    this.W = Math.max(1, w);
    this.H = Math.max(1, h);
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.layout();
  }

  setMuted(m: boolean) {
    this.muted = m;
  }

  setSafeTop(px: number) {
    this.safeTop = Math.max(0, px);
    this.layout();
  }

  // ---------- public controls ----------
  toMenu(previewLevel = 1) {
    this.build(previewLevel);
    this.phase = "menu";
    this.emit();
  }

  /** fresh = true resets the crash count (new level or replay). */
  start(n: number, fresh = true) {
    this.unlockAudio();
    if (fresh) this.crashes = 0;
    this.build(n);
    this.phase = "playing";
    this.banner = 2.4;
    this.emit();
  }

  restart() {
    this.start(this.n, false);
  }

  pause() {
    if (this.phase !== "playing") return;
    this.phase = "paused";
    this.emit();
  }

  resume() {
    if (this.phase !== "paused") return;
    this.phase = "playing";
    this.last = performance.now();
    this.emit();
  }

  get level() {
    return this.n;
  }

  get levelCount() {
    return LEVELS.length;
  }

  /**
   * Swipe. From rest, the train slides in direction d until a wall or crate stops it.
   * A swipe during a slide waits and applies when the train stops.
   */
  steer(d: number) {
    if (this.phase !== "playing") return;
    this.lastSteer = d;
    if (!this.sliding) this.beginSlide(d);
    else this.queued = d;
  }

  /** Pre-compute the full swipe path, then animate the head through every waypoint. */
  private beginSlide(d: number) {
    const trace = slideWithTrace(this.L, this.s, d);
    if (!trace.ok) {
      if (trace.kind === "body") this.crash();
      return;
    }
    if (trace.steps.length === 0) return;
    this.pushUndo();
    haptic("tap");
    this.slideStart = copyState(this.s);
    // Frozen copies so applyStepResult / this.s never mutates the trace.
    this.slideSteps = trace.steps.map((r) => ({ ...r, state: copyState(r.state) }));
    this.slideDirs = trace.dirs;
    this.slideCells = [this.s.head, ...trace.steps.map((r) => r.state.head)];
    this.finishUnloadOnDeparture();
    this.unloadVisual = null;
    this.slideEndsStop = trace.stopped;
    this.dir = trace.dirs[0] ?? d;
    this.sliding = true;
    this.stopping = false;
    this.queued = -1;
    const last = trace.steps[trace.steps.length - 1]!;
    const pauseAtEnd = trace.stopped && (this.L.dot[trace.final.head] === 1 || last.delivered > 0);
    this.moveEase = pauseAtEnd;
    const segs = Math.max(1, this.slideCells.length - 1);
    const segDur = this.interval();
    this.moveDur = segDur * segs * (segs > 2 ? 0.78 : 1) * (pauseAtEnd ? STOP_SLOW : 1);
    this.acc = 0;
    this.prevPath = this.path(this.s);
    this.slideApplied = 0;
    this.slideSeq++;
    this.visualFrame = null;
    this.visualFrameKey = "";
    this.travelRoute = this.pathCellsToRouteTailHead(this.path(this.s));
  }

  private finishUnloadOnDeparture() {
    const unload = this.unloadVisual;
    if (!unload) return;
    const frame = this.buildVisualTrainFrame();
    if (!frame) return;
    const target = this.center(unload.crateCell);
    let survivor = 0;
    for (let i = 1; i < frame.carByPart.length; i++) {
      const color = frame.carByPart[i]!;
      if (color < 0) continue;
      if (color === this.s.cars[survivor]) { survivor++; continue; }
      const p = frame.fruitPos[i - 1];
      if (p) this.quickUnload.push({ x: p.x, y: p.y, tx: target.x, ty: target.y, color, elapsed: 0 });
    }
  }

  private clearSlideTrace() {
    this.unloadVisual = null;
    this.slideStart = null;
    this.slideSteps = [];
    this.slideDirs = [];
    this.slideCells = [];
    this.slideEndsStop = false;
    this.slideApplied = 0;
    this.slideDebugLast = "";
    this.visualFrame = null;
    this.visualFrameKey = "";
    this.travelRoute = [];
  }

  private pushRouteTail(pts: { x: number; y: number }[], p: { x: number; y: number }) {
    if (!pts.length) {
      pts.push(p);
      return;
    }
    if (Math.hypot(p.x - pts[0]!.x, p.y - pts[0]!.y) < 0.35) return;
    pts.unshift(p);
  }

  /** Extend travelled-route history when a discrete slide step lands (incl. tail growth). */
  private extendTravelRouteOnStep(prevLen: number) {
    const cur = this.path(this.s);
    const headPt = this.center(cur[0]!);
    this.pushRoutePoint(this.travelRoute, headPt);
    if (cur.length > prevLen) {
      this.pushRouteTail(this.travelRoute, this.center(cur[cur.length - 1]!));
    }
  }

  /**
   * Apply traced steps in lockstep with animation so mask/cars/field fruit match the head sweep.
   */
  private syncSlideToAnimation() {
    if (!this.sliding || !this.slideStart || !this.slideSteps.length) return;
    const n = this.slideSteps.length;
    const u = this.headSlideT() * n;
    while (this.slideApplied < n && u >= this.slideApplied + SLIDE_STEP_APPLY) {
      const prevLen = this.path(this.s).length;
      this.applyStepResult(this.slideSteps[this.slideApplied]!);
      this.extendTravelRouteOnStep(prevLen);
      this.slideApplied++;
      this.prevPath = this.path(this.s);
    }
    this.logSlideTrace(u);
  }

  /** Set localStorage snackySlideDebug=1 to log during swipes. */
  private logSlideTrace(u: number) {
    if (typeof localStorage === "undefined" || localStorage.getItem("snackySlideDebug") !== "1") return;
    const n = this.slideSteps.length;
    const seg = Math.min(Math.floor(u), Math.max(0, n - 1));
    const lt = u - seg;
    const eaten = this.slideSteps
      .slice(0, this.slideApplied)
      .filter((s) => s.ate >= 0)
      .map((s) => s.ate);
    const tail = this.s.cars.length ? this.s.cars[this.s.cars.length - 1] : "—";
    const msg = `u=${u.toFixed(3)} seg=${seg} t=${lt.toFixed(3)} head=${this.s.head} applied=${this.slideApplied}/${n} eaten=[${eaten}] carsLen=${this.s.cars.length} headCar=${this.s.cars[0] ?? "—"} tailCar=${tail} cars=[${this.s.cars.join(",")}]`;
    if (msg !== this.slideDebugLast) {
      this.slideDebugLast = msg;
      console.log("[snacky slide]", msg);
    }
  }

  /** Set localStorage snackyRenderDebug=1 — one line per frame while sliding (over pass). */
  private logRenderDebug(
    frame: VisualTrainFrame | null,
    parts: number,
    visLen: number,
    linkCount: number,
    under: boolean[],
  ) {
    if (typeof localStorage === "undefined" || localStorage.getItem("snackyRenderDebug") !== "1") return;
    const msg = `slide=${this.sliding ? "yes" : "no"} parts=${parts} vis=${visLen} links=${linkCount} measuredLen=${frame?.measuredBodyLen.toFixed(1) ?? "—"} expected=${frame?.expectedBodyLen.toFixed(1) ?? "—"} under=${under.filter(Boolean).length}/${under.length} cars=${this.s.cars.length}`;
    if (msg !== this.renderDebugLast) {
      this.renderDebugLast = msg;
      console.log("[snacky render]", msg);
    }
  }

  // ---------- internals ----------
  private build(n: number) {
    this.n = n;
    this.L = parseLevel(LEVELS[(n - 1) % LEVELS.length]);
    this.s = initialState(this.L);
    // Crates take 9 fruit each, and new fruit keeps appearing until every crate is full.
    // Every crate in every station's queue counts, so a color can be in several crates.
    this.total = this.L.stationColors.reduce((a, c) => a + c.length, 0) * CRATE_CAP;
    this.prevPath = this.path(this.s);
    this.dir = 1;
    this.sliding = false;
    this.queued = -1;
    this.acc = 0;
    this.stopping = false;
    this.clearSlideTrace();
    this.stuck = false;
    this.crateShake.clear();
    this.moveEase = false;
    this.moveDur = this.interval();
    this.eaten = 0;
    this.delivered = 0;
    this.paidCrates = 0;
    this.paidEaten = 0;
    this.magnetT = 0;
    this.flying = [];
    this.notifyMagnet();
    this.clearUndo(); // also tells the UI, so the button greys out instead of staying lit with nothing to undo
    this.particles = [];
    this.quickUnload = [];
    this.leaving = [];
    this.appear = this.L.stationCell.map(() => 9);
    this.t = 0;
    this.crashT = 0;
    this.shake = 0;
    this.settleT = 0;
    this.impactSquash = 0;
    this.carPulse = [];
    this.fruitPop.clear();
    this.gateFlip.clear();
    this.layout();
    this.refill(true); // a level starts with at least 10 fruit on the field
    this.primeFruitSpawn();
    this.maybeSpawnGolden();
  }

  setBonusCoinListener(cb: ((n: number) => void) | null) {
    this.onBonusCoins = cb;
  }

  /** Drive shimmer on golden fruit in the menu catalog. */
  setAnimTime(t: number) {
    this.t = t;
  }

  /** Fruit silhouettes + crate stripe colors (menu reference). */
  renderFruitCatalog() {
    const { ctx, W, H, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    this.drawFruitCatalogGrid(W, H);
  }

  private drawFruitCatalogGrid(W: number, H: number) {
    const { ctx } = this;
    const cols = 4;
    const rows = 2;
    const pad = 10;
    const top = 36;
    const cellW = (W - pad * (cols + 1)) / cols;
    const cellH = (H - top - pad * (rows + 1)) / rows;

    ctx.fillStyle = "#17122e";
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = "center";
    ctx.fillStyle = "#ffd54a";
    ctx.font = `900 ${clamp(W * 0.055, 15, 20)}px ${FONT}`;
    ctx.fillText("Fruit guide · crate stripe colors", W / 2, pad + 14);

    for (let k = 0; k < FRUIT_COUNT; k++) {
      const colIdx = k % cols;
      const row = Math.floor(k / cols);
      const x0 = pad + colIdx * (cellW + pad);
      const y0 = top + pad + row * (cellH + pad);
      const cx = x0 + cellW / 2;
      const cy = y0 + cellH * 0.36;
      const r = Math.min(cellW, cellH) * 0.19;
      const st = PALETTE[k];

      ctx.fillStyle = "rgba(255,255,255,0.07)";
      ctx.beginPath();
      ctx.roundRect(x0, y0, cellW, cellH, 10);
      ctx.fill();

      this.fruitBall(cx, cy - r * 0.15, r, k, true);

      const s = Math.min(cellW * 0.52, 48);
      const wx = cx - s / 2;
      const wy = cy + r * 1.05;
      const wood = "#c98a45";
      const woodDark = "#4a2a10";
      ctx.fillStyle = wood;
      ctx.beginPath();
      ctx.roundRect(wx, wy, s, s * 0.52, s * 0.1);
      ctx.fill();
      ctx.strokeStyle = woodDark;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = st.fill;
      ctx.beginPath();
      ctx.roundRect(wx, wy + s * 0.36, s, s * 0.11, [s * 0.04, s * 0.04, 0, 0]);
      ctx.fill();
      ctx.strokeStyle = st.dark;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = "#fff";
      ctx.font = `800 ${clamp(cellW * 0.105, 10, 13)}px ${FONT}`;
      ctx.fillText(`ID ${k} · ${CATALOG_LABELS[k]}`, cx, y0 + cellH - 30);
      ctx.font = `600 ${clamp(cellW * 0.09, 9, 11)}px ${FONT}`;
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.fillText(st.fill.toUpperCase(), cx, y0 + cellH - 14);
      if (k === GOLDEN_FRUIT) {
        ctx.fillStyle = "#ffe566";
        ctx.font = `700 ${clamp(cellW * 0.08, 8, 10)}px ${FONT}`;
        ctx.fillText("Bonus spawn only", cx, y0 + cellH - 2);
      }
    }
  }

  /** Rare shiny fruit on a dead-end spur (bonus coins + multi-slot delivery). */
  private maybeSpawnGolden() {
    if (this.n < 8) return;
    const chance = this.n >= 28 ? 0.78 : this.n >= 18 ? 0.58 : 0.38;
    if (Math.random() > chance) return;
    const L = this.L;
    const spurs: number[] = [];
    for (let c = 0; c < L.cols * L.rows; c++) {
      if (!isDeadEndSpur(L, c)) continue;
      if (L.fruitIdx[c] >= 0 && (this.s.mask & (1 << L.fruitIdx[c]))) continue;
      if (L.gateAt[c] >= 0 || L.bridge[c] >= 0) continue;
      spurs.push(c);
    }
    if (!spurs.length) return;
    const cell = spurs[Math.floor(Math.random() * spurs.length)];
    const idx = L.fruitColor.length;
    if (idx >= 31) return;
    L.fruitColor.push(GOLDEN_FRUIT);
    L.fruitIdx[cell] = idx;
    this.s = { ...this.s, mask: this.s.mask | (1 << idx) };
    this.fruitPop.set(idx, -0.08);
  }

  /** Staggered pop-in when a level (or refill batch) places fruit on the field. */
  private primeFruitSpawn(fromFruitIndex = 0) {
    const { fruitIdx } = this.L;
    let i = 0;
    for (let c = 0; c < this.L.cols * this.L.rows; c++) {
      const fi = fruitIdx[c];
      if (fi < fromFruitIndex || !(this.s.mask & (1 << fi))) continue;
      if (this.fruitPop.has(fi)) continue;
      this.fruitPop.set(fi, -i * 0.04);
      i++;
    }
  }

  private fruitPopScale(fi: number): number {
    const t = this.fruitPop.get(fi);
    if (t === undefined) return 1;
    if (t < 0) return 0;
    const u = Math.min(1, t / 0.38);
    return 0.15 + 0.95 * (1 - (1 - u) ** 3);
  }

  private easeInOut(f: number) {
    return f < 0.5 ? 2 * f * f : 1 - (-2 * f + 2) ** 2 / 2;
  }

  private easeOut(f: number) {
    return 1 - (1 - f) ** 2;
  }

  private headSlideT() {
    if (!this.sliding) {
      if (this.settleT > 0) return clamp(1 - this.settleT / SETTLE_DURATION, 0, 1);
      return 1;
    }
    const f = clamp(this.acc / this.moveDur, 0, 1);
    return this.moveEase ? this.easeOut(f) : this.easeInOut(f);
  }

  /**
   * Each train part advances through the pre-traced slide with its own lag (same as resting animation),
   * so the body follows the head's path history around corners without cutting across grass.
   */
  /** Gameplay state to read topology cells from while animating part lag. */
  private slideSnapState(partU: number): State {
    const n = this.slideSteps.length;
    const final = this.slideSteps[n - 1]!.state;
    if (!this.slideStart) return this.s;
    if (partU <= 0) return this.slideStart;
    if (partU >= n) return final;
    const seg = Math.floor(partU);
    const lt = partU - seg;
    if (lt < SLIDE_STEP_APPLY) return seg === 0 ? this.slideStart : this.slideSteps[seg - 1]!.state;
    return this.slideSteps[seg]!.state;
  }

  /**
   * Fruit color for body segment i (vis index; head is 0).
   * cars[bi] rides on body[bi-1], head-to-tail: cars[0] behind head, tail at cars[length-1].
   * Uses frozen step snapshots — not slideSnapState's before-half topology, which can hide
   * a new tail segment that is already drawn from a later step during the same slide.
   */
  /** Fruit on segment i matches the same lag snapshot as that part's position (no future-step peeking). */
  /** Road cells for link i..i-1 from a snapshot where both parts exist (lag path cells may be non-adjacent). */
  private slideLinkCells(i: number, partUs: number[], path: number[]): [number, number] {
    const tryU = [partUs[i - 1], partUs[i], Math.max(partUs[i - 1]!, partUs[i]!)] as const;
    for (const pu of tryU) {
      const st =
        pu <= 0 && this.slideStart
          ? this.slideStart
          : pu >= this.slideSteps.length
            ? this.slideSteps[this.slideSteps.length - 1]!.state
            : this.slideSnapState(pu);
      const a = this.trainCell(st, i - 1);
      const b = this.trainCell(st, i);
      if (a >= 0 && b >= 0 && this.cellStepDir(a, b) !== null) return [a, b];
    }
    const a = path[i - 1]!;
    const b = path[i]!;
    if (this.cellStepDir(a, b) !== null) return [a, b];
    return [a, b];
  }

  private slideHasPart(st: State, i: number): boolean {
    return this.trainCell(st, i) >= 0;
  }

  /** Gameplay snapshot that still owns body segment i at this part's lag time (eat / delivery / growth). */
  private slidePartSnapshot(i: number, partU: number): State | null {
    if (!this.slideStart) return this.s;
    const n = this.slideSteps.length;
    const pick = (st: State) => (this.slideHasPart(st, i) ? st : null);
    if (i === 0) {
      if (partU <= 0) return this.slideStart;
      if (partU >= n) return this.slideSteps[n - 1]!.state;
      return this.slideSnapState(partU);
    }
    if (partU <= 0) return pick(this.slideStart);
    if (partU >= n) return pick(this.slideSteps[n - 1]!.state);

    const partSt = this.slideSnapState(partU);
    let hit = pick(partSt);
    if (hit) return hit;

    const seg = Math.min(Math.floor(partU), n - 1);
    const before = seg === 0 ? this.slideStart : this.slideSteps[seg - 1]!.state;
    hit = pick(before);
    if (hit) return hit;

    const step = this.slideSteps[seg]!;
    const after = step.state;
    if (step.ate >= 0) {
      hit = pick(after);
      if (hit) return hit;
    }
    if (step.delivered > 0) {
      hit = pick(before);
      if (hit) return hit;
    }
    hit = pick(after);
    if (hit) return hit;

    for (let s = seg - 1; s >= 0; s--) {
      hit = pick(this.slideSteps[s]!.state);
      if (hit) return hit;
    }
    return pick(this.slideStart);
  }

  private trainRoadForPart(i: number, partU: number): number {
    const st = this.slidePartSnapshot(i, partU);
    if (!st) return -1;
    return this.trainCell(st, i);
  }

  /** Lag snapshot first; slide-start / final pose when short swipes can’t resolve long trains. */
  private resolvedTrainRoad(i: number, partU: number, slideU: number): number {
    const tryAt = (pu: number) => {
      const r = this.trainRoadForPart(i, pu);
      return r >= 0 ? r : -1;
    };
    let r = tryAt(partU);
    if (r >= 0) return r;
    if (partU > 0) {
      r = tryAt(0);
      if (r >= 0) return r;
    }
    const n = this.slideSteps.length;
    if (n && slideU >= n - 1e-3) {
      r = this.trainCell(this.slideSteps[n - 1]!.state, i);
      if (r >= 0) return r;
    }
    if (this.slideStart) {
      r = this.trainCell(this.slideStart, i);
      if (r >= 0) return r;
    }
    return -1;
  }

  private carForSegment(i: number, partU: number): number {
    if (i === 0) return -1;
    const bi = i - 1;
    const st = this.slidePartSnapshot(i, partU);
    if (!st || this.trainCell(st, i) < 0) return -1;
    return bi < st.cars.length ? st.cars[bi]! : -1;
  }

  private pushRouteCell(pts: { x: number; y: number }[], cell: number) {
    if (pts.length) {
      const tip = pts[pts.length - 1]!;
      const prevCell = this.cellAt(tip.x, tip.y);
      if (prevCell >= 0 && prevCell !== cell && this.cellStepDir(prevCell, cell) === null) {
        const corner = roadCornerBetween(this.L, prevCell, cell);
        if (corner !== null) this.pushRoutePoint(pts, this.center(corner));
      }
    }
    this.pushRoutePoint(pts, this.center(cell));
  }

  private pushRoutePoint(pts: { x: number; y: number }[], p: { x: number; y: number }) {
    if (!pts.length) {
      pts.push(p);
      return;
    }
    const q = pts[pts.length - 1]!;
    if (Math.hypot(p.x - q.x, p.y - q.y) > 0.35) pts.push(p);
  }

  /** Logical cells tail → head as centre polyline (adjacent track tiles only). */
  private pathCellsToRouteTailHead(cells: number[]): { x: number; y: number }[] {
    const pts: { x: number; y: number }[] = [];
    for (let i = cells.length - 1; i >= 0; i--) this.pushRoutePoint(pts, this.center(cells[i]!));
    return pts;
  }

  private buildRoutePolyline(): {
    pts: { x: number; y: number }[];
    cum: number[];
    /** Arc length to the animated head. */
    headArc: number;
  } {
    const pts: { x: number; y: number }[] = [];
    if (this.sliding && this.slideStart && this.slideSteps.length && this.slideCells.length) {
      // Build from the frozen starting body and chronological head trace.
      const start = this.path(this.slideStart);
      for (let i = start.length - 1; i >= 0; i--) {
        this.pushRouteCell(pts, start[i]!);
      }
      const n = this.slideSteps.length;
      const u = Math.min(n, Math.max(0, this.headSlideT() * n));
      const seg = Math.min(Math.floor(u), n - 1);
      for (let i = 1; i <= seg; i++) {
        this.pushRouteCell(pts, this.slideCells[i]!);
      }
      const cellA = this.slideCells[seg]!;
      const cellB = this.slideCells[seg + 1] ?? cellA;
      // Global easing is already applied by headSlideT.
      const head = this.lerpTrack(cellA, cellB, u - seg);
      const tip = pts[pts.length - 1]!;
      if (head.x !== tip.x || head.y !== tip.y) pts.push(head);
      const cum = polylineCumulative(pts);
      return { pts, cum, headArc: cum[cum.length - 1]! };
    } else {
      const logical = this.path(this.s);
      const headT = this.headSlideT();
      if (headT < 1 - 1e-4 && this.prevPath.length) {
        for (let i = this.prevPath.length - 1; i >= 0; i--) this.pushRoutePoint(pts, this.center(this.prevPath[i]!));
        this.pushRoutePoint(pts, this.lerpTrack(this.prevPath[0] ?? logical[0]!, logical[0]!, headT));
      } else {
        for (let i = logical.length - 1; i >= 0; i--) this.pushRoutePoint(pts, this.center(logical[i]!));
      }
    }
    const cum = polylineCumulative(pts);
    return { pts, cum, headArc: cum[cum.length - 1]! };
  }

  private legAxis(a: { x: number; y: number }, b: { x: number; y: number }): number {
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    return dx >= dy ? 0 : 1;
  }

  private legPassesUnder(a: { x: number; y: number }, b: { x: number; y: number }): boolean {
    const axis = this.legAxis(a, b);
    for (const pt of [a, b]) {
      const cell = this.cellAt(pt.x, pt.y);
      if (cell < 0) continue;
      const over = this.L.bridge[cell]!;
      if (over >= 0 && axis !== over) return true;
    }
    return false;
  }

  private headPassesUnder(frame: VisualTrainFrame): boolean {
    if (frame.vis.length >= 2) return this.legPassesUnder(frame.vis[1]!, frame.vis[0]!);
    const c = frame.path[0] ?? this.cellAt(frame.vis[0]!.x, frame.vis[0]!.y);
    if (c < 0 || this.L.bridge[c]! < 0) return false;
    const axis = frame.dir % 2 === 1 ? 0 : 1;
    return axis !== this.L.bridge[c]!;
  }

  private ensureVisualFrame(): VisualTrainFrame | null {
    const key = `${this.renderFrame}:${this.slideSeq}:${this.acc.toFixed(4)}:${this.settleT.toFixed(3)}`;
    if (key === this.visualFrameKey && this.visualFrame) return this.visualFrame;
    this.visualFrameKey = key;
    this.visualFrame = this.buildVisualTrainFrame();
    return this.visualFrame;
  }

  private buildVisualTrainFrame(): VisualTrainFrame | null {
    const logical = this.path(this.s);
    const unload = !this.sliding ? this.unloadVisual : null;
    const removedCount = unload ? Math.max(0, unload.oldCars.length - this.s.cars.length) : 0;
    const progress = unload ? Math.min(removedCount, unload.elapsed / 0.12) : 0;
    const completed = Math.floor(progress);
    const contraction = this.easeOut(progress - completed);
    const extra = Math.max(0, removedCount - completed - contraction);
    // Match surviving cars in order; unload the other cars front to back.
    const visualCars: { color: number; distance: number }[] = [];
    if (unload) {
      let survivor = 0;
      let removed = 0;
      for (let j = 0; j < unload.oldCars.length; j++) {
        const color = unload.oldCars[j]!;
        const keep = survivor < this.s.cars.length && color === this.s.cars[survivor];
        if (keep) survivor++;
        const shift = Math.min(removed, completed) + (removed > completed ? contraction : 0);
        if (keep || removed > completed) visualCars.push({ color, distance: j + 0.5 - shift });
        if (!keep) removed++;
      }
    }
    const N = logical.length + Math.ceil(extra);
    if (N < 1) return null;

    const route = unload ? { pts: unload.pts, cum: polylineCumulative(unload.pts) } : null;
    const { pts, cum, headArc } = route
      ? { ...route, headArc: route.cum[route.cum.length - 1]! }
      : this.buildRoutePolyline();
    if (!pts.length) return null;

    const pitch = this.cs;
    const expectedBodyLen = Math.max(0, (logical.length - 1 + extra) * pitch);
    const partDistance = (i: number) => Math.min(i * pitch, expectedBodyLen);
    let offRoadVerts = 0;
    for (const p of pts) {
      const c = this.cellAt(p.x, p.y);
      if (c < 0 || this.L.wall[c] || this.L.board[c]) offRoadVerts++;
    }

    const vis: { x: number; y: number }[] = [];
    const path: number[] = [];
    const te: number[] = [];
    const carByPart: number[] = [];
    const fruitPos: { x: number; y: number }[] = [];
    const spacings: number[] = [];

    for (let i = 0; i < N; i++) {
      const p = sampleArc(pts, cum, headArc - partDistance(i));
      vis.push(p);
      const at = this.cellAt(p.x, p.y);
      path.push(at >= 0 ? at : logical[Math.min(i, N - 1)]!);
      carByPart.push(i === 0 ? -1 : unload ? (visualCars[i - 1]?.color ?? -1) : i - 1 < this.s.cars.length ? this.s.cars[i - 1]! : -1);
      if (i > 0) {
        const d = Math.hypot(p.x - vis[i - 1]!.x, p.y - vis[i - 1]!.y);
        spacings.push(d);
        const fruitDistance = (unload ? (visualCars[i - 1]?.distance ?? i - 0.5) : i - 0.5) * pitch;
        fruitPos.push(sampleArc(pts, cum, headArc - Math.min(fruitDistance, expectedBodyLen)));
      }
      te.push(0);
    }

    // Correct corner crowding locally, without changing the body route or gameplay.
    // Keep each fruit within its own link and keep head/tail clearances fixed.
    if (!unload && fruitPos.length > 2 && headArc >= expectedBodyLen - 0.01) {
      const offsets = fruitPos.map(() => 0);
      const atDistance = (i: number) => sampleArc(pts, cum, headArc - (i + 0.5) * pitch - offsets[i]!);
      const nearBridge = (p: { x: number; y: number }) => {
        const c = this.cellAt(p.x, p.y);
        return c < 0 || this.L.bridge[c] >= 0;
      };
      for (let pass = 0; pass < 6; pass++) {
        for (let i = 0; i + 1 < offsets.length; i++) {
          const a = atDistance(i), b = atDistance(i + 1);
          if (nearBridge(a) || nearBridge(b)) continue;
          const gap = Math.hypot(a.x - b.x, a.y - b.y);
          const correction = clamp((pitch * 0.94 - gap) * 0.22, -pitch * 0.025, pitch * 0.045);
          if (i > 0) offsets[i] = clamp(offsets[i]! - correction, -pitch * 0.16, pitch * 0.16);
          if (i + 1 < offsets.length - 1) offsets[i + 1] = clamp(offsets[i + 1]! + correction, -pitch * 0.16, pitch * 0.16);
        }
      }
      for (let i = 1; i + 1 < fruitPos.length; i++) {
        const p = atDistance(i);
        if (!nearBridge(p) && !nearBridge(fruitPos[i]!)) fruitPos[i] = p;
      }
    }

    const links: VisualTrainFrame["links"] = [];
    let measuredBodyLen = 0;
    let maxArcLinkDev = 0;
    let maxPolylineStretchDev = 0;
    for (let i = 1; i < N; i++) {
      const d0 = headArc - partDistance(i);
      const d1 = headArc - partDistance(i - 1);
      const poly = extractArcSegment(pts, cum, d0, d1);
      const legs = splitPolylineByFlag(poly, (leg) => this.legPassesUnder(poly[leg]!, poly[leg + 1]!));
      const under = legs.some((l) => l.under);
      const linkLen = polylineLength(poly);
      const arcSpan = Math.max(0, d1 - d0);
      measuredBodyLen += linkLen;
      if (pitch > 1e-3) {
        if (linkLen + 1e-3 < arcSpan) {
          maxArcLinkDev = Math.max(maxArcLinkDev, (arcSpan - linkLen) / pitch);
        }
        if (linkLen > arcSpan + 1e-3) {
          maxPolylineStretchDev = Math.max(maxPolylineStretchDev, (linkLen - arcSpan) / pitch);
        }
      }
      links.push({ i, polyline: poly, under, partA: i - 1, partB: i, legs });
    }

    let maxChordSpacingDev = 0;
    for (let i = 1; i < vis.length; i++) {
      const d = Math.hypot(vis[i]!.x - vis[i - 1]!.x, vis[i]!.y - vis[i - 1]!.y);
      if (pitch > 1e-3) maxChordSpacingDev = Math.max(maxChordSpacingDev, Math.abs(d - pitch) / pitch);
    }
    let maxFruitArcDev = 0;
    for (let i = 0; i < fruitPos.length; i++) {
      const arc = headArc - (i + 0.5) * pitch;
      const ref = sampleArc(pts, cum, arc);
      const d = Math.hypot(fruitPos[i]!.x - ref.x, fruitPos[i]!.y - ref.y);
      if (pitch > 1e-3) maxFruitArcDev = Math.max(maxFruitArcDev, d / pitch);
    }
    const maxSpacingDev = maxArcLinkDev;

    let dir = this.dir;
    if (this.sliding && this.slideSteps.length) {
      const n = this.slideSteps.length;
      const f = this.headSlideT();
      const u = Math.min(f * n, Math.max(0, n - 1e-9));
      const headSeg = Math.min(Math.floor(u), n - 1);
      dir = this.slideDirs[headSeg] ?? this.dir;
    } else if (logical.length > 1) {
      const d = this.cellStepDir(logical[1]!, logical[0]!);
      if (d !== null) dir = d;
    }

    return {
      logicalLen: N,
      pitch,
      measuredBodyLen,
      expectedBodyLen,
      routeArcLen: headArc,
      maxSpacingDev,
      maxArcLinkDev,
      maxPolylineStretchDev,
      maxChordSpacingDev,
      maxFruitArcDev,
      offRoadVerts,
      spacings,
      vis,
      path,
      te,
      carByPart,
      dir,
      links,
      fruitPos,
      headArc,
      routePts: pts,
      routeCum: cum,
    };
  }

  private strokeRoutePolyline(
    ctx: CanvasRenderingContext2D,
    poly: { x: number; y: number }[],
    lineWidth: number,
    offsetY = 0,
  ) {
    if (poly.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(poly[0]!.x, poly[0]!.y + offsetY);
    for (let k = 1; k < poly.length; k++) ctx.lineTo(poly[k]!.x, poly[k]!.y + offsetY);
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }

  private visForPass(frame: VisualTrainFrame, pass: "under" | "over") {
    return frame.vis.map((v, i) => ({
      x: v.x,
      y: v.y + (pass === "over" ? this.bridgeArcDy(frame.path[i]!, frame.te[i]!) : 0),
    }));
  }

  private polylineForPass(poly: { x: number; y: number }[], pass: "under" | "over") {
    if (pass === "under") return poly.map((p) => ({ x: p.x, y: p.y }));
    return poly.map((p) => {
      const c = this.cellAt(p.x, p.y);
      const arc = c >= 0 ? this.bridgeArcDy(c, 0.5) : 0;
      return { x: p.x, y: p.y + arc };
    });
  }

  /**
   * One canvas stroke per contiguous same-pass run. Internal body joints are never retracted.
   * Dead-end caps are pulled in only at the real head or tail, and only when that cell
   * has no road neighbor outward. `partA` / `partB` are part indexes; road cells come from `cur`.
   */
  private bodyStrokeRuns(
    frame: VisualTrainFrame,
    cur: number[],
    activeLinks: number[],
    drawing: boolean,
    lineWidth: number,
  ): { pts: { x: number; y: number }[]; tail: boolean }[] {
    type Run = {
      pts: { x: number; y: number }[];
      retractStart: boolean;
      startOut: number;
      startIn: number;
      retractEnd: boolean;
      endOut: number;
      endIn: number;
      tail: boolean;
    };
    const runs: { pts: { x: number; y: number }[]; tail: boolean }[] = [];
    const L = frame.logicalLen;
    let run: Run | null = null;

    const open = (seg: { x: number; y: number }[], headSide: boolean, tailSide: boolean, cellA: number, cellB: number): Run => ({
      pts: seg.map((p) => ({ ...p })),
      retractStart: headSide,
      startOut: cellA,
      startIn: cellB,
      retractEnd: tailSide,
      endOut: cellB,
      endIn: cellA,
      tail: tailSide,
    });

    for (const link of frame.links) {
      if (!activeLinks.includes(link.i)) {
        this.commitBodyRun(run, runs, lineWidth);
        run = null;
        continue;
      }
      const cellA = cur[link.partA] ?? frame.path[link.partA] ?? -1;
      const cellB = cur[link.partB] ?? frame.path[link.partB] ?? -1;
      const ordered = link.legs.map((leg, idx) => ({ leg, idx })).reverse();
      for (const { leg, idx } of ordered) {
        if (leg.under !== drawing) {
          this.commitBodyRun(run, runs, lineWidth);
          run = null;
          continue;
        }
        const seg = [...leg.pts].reverse();
        if (seg.length < 2) continue;
        const headSide = link.partA === 0 && idx === link.legs.length - 1;
        const tailSide = link.partB === L - 1 && idx === 0;
        if (!run) {
          run = open(seg, headSide, tailSide, cellA, cellB);
          continue;
        }
        const end = run.pts[run.pts.length - 1]!;
        const start = seg[0]!;
        if (Math.hypot(end.x - start.x, end.y - start.y) > 2) {
          this.commitBodyRun(run, runs, lineWidth);
          run = open(seg, headSide, tailSide, cellA, cellB);
          continue;
        }
        const skip = Math.hypot(end.x - start.x, end.y - start.y) < 0.45 ? 1 : 0;
        for (let k = skip; k < seg.length; k++) run.pts.push({ ...seg[k]! });
        if (tailSide) {
          run.retractEnd = true;
          run.endOut = cellB;
          run.endIn = cellA;
          run.tail = true;
        }
      }
    }
    this.commitBodyRun(run, runs, lineWidth);
    return runs;
  }

  private commitBodyRun(
    run: {
      pts: { x: number; y: number }[];
      retractStart: boolean;
      startOut: number;
      startIn: number;
      retractEnd: boolean;
      endOut: number;
      endIn: number;
      tail: boolean;
    } | null,
    runs: { pts: { x: number; y: number }[]; tail: boolean }[],
    lineWidth: number,
  ) {
    if (!run || run.pts.length < 2) return;
    if (run.retractStart) this.retractExposedEndpoint(run.pts, "start", run.startOut, run.startIn, lineWidth);
    if (run.retractEnd) this.retractExposedEndpoint(run.pts, "end", run.endOut, run.endIn, lineWidth);
    runs.push({ pts: run.pts, tail: run.tail });
  }

  /** Pull only an exposed stroke tip back so its round cap stays off the grass. */
  private retractExposedEndpoint(
    pts: { x: number; y: number }[],
    end: "start" | "end",
    outwardCell: number,
    inwardCell: number,
    lineWidth: number,
  ) {
    if (pts.length < 2 || outwardCell < 0 || inwardCell < 0) return;
    const into = this.cellStepDir(inwardCell, outwardCell);
    if (into === null || this.hasFloorNeighbor(outwardCell, into)) return;
    const cap = lineWidth * 0.5;
    if (end === "start") this.retractStrokeCap(pts, 0, 1, cap);
    else this.retractStrokeCap(pts, pts.length - 1, pts.length - 2, cap);
  }

  private polylineMidpoint(pts: { x: number; y: number }[]) {
    if (pts.length < 2) return pts[0] ?? { x: 0, y: 0 };
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
    }
    const half = total * 0.5;
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const seg = Math.hypot(b.x - a.x, b.y - a.y);
      if (acc + seg >= half) {
        const u = seg > 1e-6 ? (half - acc) / seg : 0;
        return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
      }
      acc += seg;
    }
    return pts[pts.length - 1]!;
  }

  private segmentSlideT(i: number, headT: number) {
    let t = headT - i * SEG_LAG;
    if (this.settleT > 0 && i > 0) {
      const u = 1 - this.settleT / SETTLE_DURATION;
      t = Math.min(1, t + (1 - headT) * u);
    }
    t = clamp(t, 0, 1);
    return this.moveEase ? this.easeOut(t) : this.easeInOut(t);
  }

  private bridgeArcDy(cell: number, segT: number) {
    if (this.L.bridge[cell] < 0) return 0;
    return -this.cs * 0.2 * Math.sin(Math.PI * clamp(segT, 0, 1));
  }

  private path(s: State) {
    return [s.head, ...s.body];
  }

  /**
   * Gameplay path for dead-end clips — stable during slides (`this.s` is sync'd to animation).
   * Lagged slide.path cells can be non-adjacent and wrongly clip the whole train.
   */
  private trainClipPath(): number[] {
    return this.path(this.s);
  }

  /** Road cell for train part i (0 = head), or -1 when that part does not exist yet. */
  private trainCell(st: State, i: number): number {
    if (i === 0) return st.head;
    const bi = i - 1;
    return bi < st.body.length ? st.body[bi]! : -1;
  }

  /** Cardinal step from one road cell to an adjacent one. */
  private cellStepDir(from: number, to: number): number | null {
    const cols = this.L.cols;
    const dx = (to % cols) - (from % cols);
    const dy = Math.floor(to / cols) - Math.floor(from / cols);
    if (dx === 1) return 1;
    if (dx === -1) return 3;
    if (dy === 1) return 2;
    if (dy === -1) return 0;
    return null;
  }

  /** Open track tile one step from `cell` (hedge and boards count as closed). */
  private hasFloorNeighbor(cell: number, dir: number): boolean {
    const { cols, rows, wall, board } = this.L;
    const x = (cell % cols) + DX[dir];
    const y = Math.floor(cell / cols) + DY[dir];
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    const n = y * cols + x;
    return !wall[n] && !board[n];
  }

  /** Pull a polyline vertex back so round caps do not paint onto grass at dead ends. */
  private retractStrokeCap(pts: { x: number; y: number }[], end: number, toward: number, dist: number) {
    const a = pts[end]!;
    const b = pts[toward]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return;
    const step = Math.min(dist, len * 0.45);
    pts[end] = { x: a.x + (dx / len) * step, y: a.y + (dy / len) * step };
  }

  /**
   * Move between two adjacent road cells along the lane centerline (one axis moves, one is fixed).
   */
  private lerpTrack(cellA: number, cellB: number, t: number): { x: number; y: number } {
    const a = this.center(cellA);
    const b = this.center(cellB);
    const cols = this.L.cols;
    const dx = (cellB % cols) - (cellA % cols);
    const dy = Math.floor(cellB / cols) - Math.floor(cellA / cols);
    if (dx !== 0 && dy === 0) return { x: a.x + (b.x - a.x) * t, y: a.y };
    if (dy !== 0 && dx === 0) return { x: a.x, y: a.y + (b.y - a.y) * t };
    return t < 0.5 ? a : b;
  }

  /**
   * Body link endpoints locked to track centerlines; L-shaped through the corner tile when legs differ.
   */
  private trackLinkEndpoints(
    pA: { x: number; y: number },
    pB: { x: number; y: number },
    cellA: number,
    cellB: number,
  ): { x: number; y: number }[] {
    const cols = this.L.cols;
    const ca = cellA % cols;
    const cb = cellB % cols;
    const ra = Math.floor(cellA / cols);
    const rb = Math.floor(cellB / cols);
    if (ra === rb) {
      const y = this.center(cellA).y;
      return [
        { x: pA.x, y },
        { x: pB.x, y },
      ];
    }
    if (ca === cb) {
      const x = this.center(cellA).x;
      return [
        { x, y: pA.y },
        { x, y: pB.y },
      ];
    }
    const cornerCell = roadCornerBetween(this.L, cellA, cellB);
    if (cornerCell === null) return [pA, pB];
    const corner = this.center(cornerCell);
    if (Math.floor(cellA / cols) === Math.floor(cornerCell / cols)) {
      return [
        { x: pA.x, y: this.center(cellA).y },
        corner,
        { x: this.center(cellB).x, y: corner.y },
      ];
    }
    return [
      { x: this.center(cellA).x, y: pA.y },
      corner,
      { x: corner.x, y: this.center(cellB).y },
    ];
  }

  private strokeTrackSegment(
    ctx: CanvasRenderingContext2D,
    vis: { x: number; y: number }[],
    cellA: number,
    cellB: number,
    i: number,
    lineWidth: number,
    offsetY = 0,
  ) {
    const pA = vis[i - 1]!;
    const pB = vis[i]!;
    const onRoad = this.cellStepDir(cellA, cellB) !== null;
    const pts = onRoad
      ? this.trackLinkEndpoints(pA, pB, cellA, cellB).map((p) => ({ ...p }))
      : [pA, pB];
    if (onRoad) {
      const cap = lineWidth * 0.5;
      const intoA = this.cellStepDir(cellB, cellA);
      if (intoA !== null && !this.hasFloorNeighbor(cellA, intoA)) this.retractStrokeCap(pts, 0, 1, cap);
      const intoB = this.cellStepDir(cellA, cellB);
      if (intoB !== null && !this.hasFloorNeighbor(cellB, intoB)) this.retractStrokeCap(pts, pts.length - 1, pts.length - 2, cap);
    }
    ctx.beginPath();
    ctx.moveTo(pts[0]!.x, pts[0]!.y + offsetY);
    for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k]!.x, pts[k]!.y + offsetY);
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }

  private linkMidpoint(vis: { x: number; y: number }[], cellA: number, cellB: number, i: number) {
    const pA = vis[i - 1]!;
    const pB = vis[i]!;
    const pts =
      this.cellStepDir(cellA, cellB) !== null
        ? this.trackLinkEndpoints(pA, pB, cellA, cellB)
        : [pA, pB];
    if (pts.length === 2) {
      return { x: (pts[0]!.x + pts[1]!.x) / 2, y: (pts[0]!.y + pts[1]!.y) / 2 };
    }
    return pts[1]!;
  }

  /** Head faces the road axis it is traveling on — not a diagonal to the lagging neck. */
  private headDrawDir(cur: number[], drawDir: number): number {
    if (this.sliding && this.slideDirs.length && this.slideSteps.length) {
      const u = this.headSlideT() * this.slideSteps.length;
      const seg = Math.min(Math.floor(u), this.slideDirs.length - 1);
      const lt = u - seg;
      if (lt >= 0.42 && seg + 1 < this.slideDirs.length && this.slideDirs[seg] !== this.slideDirs[seg + 1]) {
        return this.slideDirs[seg + 1]!;
      }
      return this.slideDirs[seg]!;
    }
    if (cur.length >= 2) {
      const d = this.cellStepDir(cur[1]!, cur[0]!);
      if (d !== null) return d;
    }
    if (this.prevPath.length >= 1 && cur.length >= 1) {
      const d = this.cellStepDir(this.prevPath[0]!, cur[0]!);
      if (d !== null) return d;
    }
    return drawDir;
  }

  private remaining() {
    return this.total - this.gotTotal();
  }

  private summary(): Summary {
    return {
      level: this.n,
      eaten: Math.min(this.eaten, this.total),
      total: this.total,
      delivered: this.delivered,
      crashes: this.crashes,
      stuck: this.stuck,
      newCrates: Math.max(0, Math.floor(this.delivered / CRATE_CAP) - this.paidCrates),
      newEaten: Math.max(0, Math.min(this.eaten, this.total) - this.paidEaten),
      stars: this.crashes === 0 ? 3 : this.crashes <= 2 ? 2 : 1,
    };
  }

  private emit() {
    if (this.phase === "crashing") return;
    this.onPhase(this.phase, this.summary());
  }

  private interval() {
    // Speeds up gently with the level (~12–17 cells/s; a touch slower than before).
    return 1.2 / Math.min(18, 12 + (this.n - 1) * 0.05);
  }

  /** Called after the train stops. A queued swipe starts the next slide right away. */
  private afterStop() {
    if (this.queued >= 0) {
      const d = this.queued;
      this.queued = -1;
      this.beginSlide(d);
    } else {
      this.sliding = false;
      this.checkStuck();
    }
  }

  private applyStepResult(r: StepResult) {
    const gotBefore = this.gotTotal();
    const gf0 = this.s.gf;
    const goldenBefore = this.s.cars.filter((c) => c === GOLDEN_FRUIT).length;
    this.s = copyState(r.state);
    if (r.moved && this.s.gf !== gf0) {
      for (let g = 0; g < 16; g++) {
        if (((gf0 ^ this.s.gf) >> g) & 1) this.gateFlip.set(g, 0.45);
      }
    }
    if (r.ate >= 0) {
      this.eaten++;
      const ateCol = r.ate;
      const burstCol = PALETTE[ateCol]?.fill ?? "#ffd54a";
      this.burst(this.s.head, [burstCol, "#fff", "#ffd54a"], r.ate === GOLDEN_FRUIT ? 14 : 8, r.ate === GOLDEN_FRUIT ? "BONUS!" : undefined);
      if (r.ate === GOLDEN_FRUIT) {
        this.onBonusCoins?.(GOLDEN_COIN_BONUS);
        haptic("deliver");
        this.tone(880, 0.12, "triangle", 0.08, 1320);
      } else {
        this.tone(620 + Math.min(this.s.cars.length, 20) * 14, 0.08, "triangle", 0.05, 900);
        haptic("nibble");
      }
      // Keep carried fruit visually steady when a new fruit joins the tail.
      this.carPulse = [];
      const eatenFi = this.L.fruitIdx[this.s.head];
      if (eatenFi >= 0) this.fruitPop.delete(eatenFi);
    }
    if (r.delivered > 0) {
      const fitted = this.gotTotal() - gotBefore;
      this.delivered += fitted;
      const goldenAfter = this.s.cars.filter((c) => c === GOLDEN_FRUIT).length;
      const goldenUsed = goldenBefore - goldenAfter;
      if (goldenUsed > 0) this.onBonusCoins?.(GOLDEN_COIN_BONUS * goldenUsed);
      this.crateShake.set(r.crateCell, 0.4);
      this.burst(r.crateCell, [PALETTE[r.crate].fill, "#fff", "#ffd54a"], 18, `+${fitted}`);
      this.tone(520, 0.12, "triangle", 0.07, 1040);
      this.tone(780, 0.16, "triangle", 0.06, undefined, 0.1);
      haptic("deliver");
      this.burst(r.crateCell, ["#fff", "#fff8e8", "#ffd54a", "#ff8fc2", "#9be58b"], 22, pickPraise(this.delivered));
    }
    if (r.replaced) {
      this.leaving.push({ cell: r.crateCell, k: r.crate, count: CRATE_CAP, t: 0 });
      this.appear[this.L.crateAt[r.crateCell]] = -0.7;
      this.burst(r.crateCell, ["#ffd54a", "#fff", PALETTE[r.crate].fill], 14);
      haptic("crate");
    }
  }

  /** Apply traced steps and end the slide animation. */
  private finishSlide() {
    if (!this.slideStart || !this.slideSteps.length) {
      this.sliding = false;
      this.clearSlideTrace();
      return;
    }
    while (this.slideApplied < this.slideSteps.length) {
      const prevLen = this.path(this.s).length;
      this.applyStepResult(this.slideSteps[this.slideApplied]!);
      this.extendTravelRouteOnStep(prevLen);
      assertTrainOnRoad(this.L, this.s);
      this.slideApplied++;
      this.prevPath = this.path(this.s);
    }
    const last = this.slideSteps[this.slideSteps.length - 1]!;
    const beforeLast = this.slideSteps.length > 1
      ? this.slideSteps[this.slideSteps.length - 2]!.state : this.slideStart;
    const unload = last.delivered > 0 && beforeLast.cars.length > this.s.cars.length
      ? { pts: this.buildRoutePolyline().pts, oldCars: [...beforeLast.cars], elapsed: 0, crateCell: last.crateCell }
      : null;
    const onJunctionDot = this.L.dot[this.s.head] === 1;
    const pause = this.slideEndsStop && (onJunctionDot || last.delivered > 0);
    const lastDir = this.slideDirs[this.slideDirs.length - 1];
    if (lastDir !== undefined) this.dir = lastDir;
    this.clearSlideTrace();
    this.unloadVisual = unload;
    this.sliding = false;
    this.acc = 0;
    this.prevPath = this.path(this.s);
    this.travelRoute = this.pathCellsToRouteTailHead(this.path(this.s));
    this.visualFrame = null;
    this.visualFrameKey = "";
    if (this.done()) {
      this.win();
      return;
    }
    this.refill();
    if (pause) {
      this.impactSquash = IMPACT_SQUASH;
      this.settleT = SETTLE_DURATION;
      this.afterStop();
    } else if (this.slideEndsStop) {
      this.impactSquash = IMPACT_SQUASH * 0.85;
      this.afterStop();
    } else this.afterStop();
  }

  /** True when every direction is blocked (wall, board, closed gate, own body, or backing up). */
  private noMoves() {
    for (let d = 0; d < 4; d++) {
      if (typeof stepOnce(this.L, this.s, d) === "object") return false;
    }
    return true;
  }

  /** At rest with nowhere to go: the level is failed, and the player can restart. */
  private checkStuck() {
    if (this.phase !== "playing" || !this.noMoves()) return;
    this.stuck = true;
    this.crash();
  }

  private crash() {
    if (this.phase !== "playing") return;
    this.phase = "crashing";
    this.magnetT = 0;
    this.notifyMagnet();
    this.notifyUndo();
    this.crashT = 0;
    this.crashes++;
    this.shake = 0.5;
    this.sliding = false;
    this.clearSlideTrace();
    this.tone(180, 0.35, "sawtooth", 0.09, 40);
    this.burst(this.s.head, ["#fff", "#ff5d8f", "#ffb3c6"], 16);
    haptic("crash");
    this.impactSquash = 0.14;
    this.settleT = 0;
  }

  /** Call after paying out a summary. Whatever it counted is not paid again later in the same level. */
  markPaid() {
    this.paidCrates = Math.floor(this.delivered / CRATE_CAP);
    this.paidEaten = Math.min(this.eaten, this.total);
  }

  /** Tell the UI how many whole seconds of magnet are left (0 when off). Called when that number changes. */
  setMagnetListener(fn: (secondsLeft: number) => void) {
    this.magnetListener = fn;
    fn(Math.ceil(this.magnetT));
  }

  private notifyMagnet() {
    const shown = Math.ceil(this.magnetT);
    if (shown === this.magnetShown) return;
    this.magnetShown = shown;
    this.magnetListener?.(shown);
  }

  get magnetActive() {
    return this.magnetT > 0;
  }

  /** Switch the magnet on for 5 seconds. The caller charges the booster. Does nothing while it is already on. */
  activateMagnet(): boolean {
    if (this.phase !== "playing" || this.magnetT > 0) return false;
    this.magnetT = MAGNET_SECONDS;
    this.notifyMagnet();
    this.tone(300, 0.2, "sawtooth", 0.05, 700);
    haptic("magnet");
    this.pullFruit();
    return true;
  }

  /**
   * Every fruit within the magnet's reach of the head that has a crate wanting its color goes straight into
   * that crate. Fruit with no matching crate is left alone. The delivery counts at once; the fruit just flies.
   */
  private pullFruit() {
    const L = this.L;
    const hx = this.s.head % L.cols;
    const hy = Math.floor(this.s.head / L.cols);
    const r2 = MAGNET_RADIUS * MAGNET_RADIUS;
    let st = this.s;
    let pulled = 0;
    for (let c = 0; c < L.cols * L.rows; c++) {
      const fi = L.fruitIdx[c];
      if (fi < 0 || !(st.mask & (1 << fi))) continue;
      const dx = (c % L.cols) - hx;
      const dy = Math.floor(c / L.cols) - hy;
      if (dx * dx + dy * dy > r2) continue;
      const k = L.fruitColor[fi];
      let station = -1;
      for (let i = 0; i < L.stationCell.length; i++) {
        if ((this.appear[i] ?? 9) < 0) continue;
        if (k === GOLDEN_FRUIT) {
          if (activeColor(L, st, i) >= 0) {
            station = i;
            break;
          }
        } else if (activeColor(L, st, i) === k) {
          station = i;
          break;
        }
      }
      if (station < 0) continue;
      const shift = 4 * station;
      const have = (st.dl >> shift) & 15;
      const slotGain = k === GOLDEN_FRUIT ? GOLDEN_DELIVERY_SLOTS : 1;
      const replaced = have + slotGain >= CRATE_CAP;
      st = {
        ...st,
        mask: st.mask & ~(1 << fi),
        dl: (st.dl & ~(15 << shift)) | ((replaced ? 0 : Math.min(15, have + slotGain)) << shift),
        sq: replaced ? st.sq + (1 << (3 * station)) : st.sq,
      };
      this.eaten++;
      this.delivered++;
      const cell = L.stationCell[station];
      this.flying.push({ from: c, to: cell, k, t: -pulled * 0.07 });
      this.crateShake.set(cell, 0.4);
      if (replaced) {
        this.leaving.push({ cell, k, count: CRATE_CAP, t: 0 });
        this.appear[station] = -0.7;
        this.burst(cell, ["#ffd54a", "#fff", PALETTE[k].fill], 14);
      }
      pulled++;
    }
    if (!pulled) return;
    this.s = st;
    this.tone(700 + Math.min(pulled, 6) * 60, 0.1, "triangle", 0.05, 1100);
    haptic(pulled > 2 ? "deliver" : "nibble");
    if (this.done()) {
      this.win();
      return;
    }
    this.refill();
  }

  /** Tell the UI how many undos are left. Called on every change. */
  setUndoListener(fn: (n: number) => void) {
    this.undoListener = fn;
    fn(this.undoStack.length);
  }

  /** Reports 0 whenever the level is not in play, so the failed screen never offers undo. */
  private notifyUndo() {
    this.undoListener?.(this.phase === "playing" ? this.undoStack.length : 0);
  }

  private pushUndo() {
    const L = this.L;
    this.undoStack.push({
      s: this.s,
      prevPath: this.prevPath,
      eaten: this.eaten,
      delivered: this.delivered,
      crashes: this.crashes,
      appear: [...this.appear],
      fruitIdx: [...L.fruitIdx],
      fruitColor: [...L.fruitColor],
    });
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.notifyUndo();
  }

  private clearUndo() {
    this.undoStack = [];
    this.notifyUndo();
  }

  /** Can undo right now: on the field with a swipe to take back. Works mid-slide too. Never on the failed screen. */
  get canUndo() {
    return this.phase === "playing" && this.undoStack.length > 0;
  }

  /**
   * Undo the last swipe. Puts back the train, its fruit, the crates and the crash count from before it.
   * Coins are never refunded: coins paid for a crate stay paid, so a crate is only ever paid once.
   */
  undo(): boolean {
    if (!this.canUndo) return false;
    const u = this.undoStack.pop()!;
    this.s = u.s;
    this.prevPath = u.prevPath;
    this.eaten = u.eaten;
    this.delivered = u.delivered;
    this.crashes = u.crashes;
    this.appear = u.appear;
    this.L.fruitIdx.set(u.fruitIdx);
    this.L.fruitColor.splice(0, this.L.fruitColor.length, ...u.fruitColor);
    this.particles = [];
    this.leaving = [];
    this.crateShake.clear();
    // Cancel any slide in progress and any swipe waiting behind it: the train is back at rest.
    this.sliding = false;
    this.queued = -1;
    this.clearSlideTrace();
    this.stuck = false;
    this.stopping = false;
    this.moveEase = false;
    this.moveDur = this.interval();
    this.acc = 0;
    this.shake = 0;
    this.phase = "playing";
    this.tone(440, 0.08, "triangle", 0.05, 330);
    haptic("tap");
    this.notifyUndo();
    this.emit();
    return true;
  }

  /** True when the level failed and a tail snip can pick it back up. */
  get canSnip() {
    return this.phase === "crashed";
  }

  /**
   * Snip the tail: every fruit on the train goes into a matching crate (anything past a full crate is dropped),
   * the rest of the train is cut off, and play resumes from where the head stopped. The caller charges the coins.
   */
  snipTail() {
    if (this.phase !== "crashed") return false;
    this.clearUndo();
    const L = this.L;
    let st = this.s;
    let moved = true;
    while (moved && st.cars.length) {
      moved = false;
      for (let i = 0; i < L.stationCell.length; i++) {
        const k = activeColor(L, st, i);
        if (k < 0) continue;
        const n = st.cars.filter((c) => c === k).length;
        if (!n) continue;
        const shift = 4 * i;
        const have = (st.dl >> shift) & 15;
        const fit = Math.min(n, CRATE_CAP - have);
        const replaced = have + fit >= CRATE_CAP;
        const dl = (st.dl & ~(15 << shift)) | ((replaced ? 0 : have + fit) << shift);
        const sq = replaced ? st.sq + (1 << (3 * i)) : st.sq;
        st = { ...st, cars: st.cars.filter((c) => c !== k), dl, sq };
        this.delivered += fit;
        const cell = L.stationCell[i];
        this.crateShake.set(cell, 0.4);
        this.burst(cell, [PALETTE[k].fill, "#fff", "#ffd54a"], 14, `+${fit}`);
        if (replaced) {
          this.leaving.push({ cell, k, count: CRATE_CAP, t: 0 });
          this.appear[i] = -0.7;
        }
        moved = true;
      }
    }
    // The tail is cut: only the head is left on the road.
    this.s = { ...st, body: [], cars: [] };
    this.prevPath = this.path(this.s);
    this.sliding = false;
    this.stopping = false;
    this.queued = -1;
    this.stuck = false;
    this.acc = 0;
    this.moveEase = false;
    this.moveDur = this.interval();
    this.tone(660, 0.1, "triangle", 0.07, 990);
    this.tone(880, 0.14, "triangle", 0.06, undefined, 0.1);
    this.phase = "playing";
    if (this.done()) {
      this.win();
      return true;
    }
    this.refill();
    this.checkStuck();
    this.emit();
    return true;
  }

  private win() {
    this.phase = "complete";
    this.magnetT = 0;
    this.notifyMagnet();
    this.sliding = false;
    this.burst(this.s.head, ["#ffd54a", "#ff8fc2", "#7ad7ff", "#9be58b", "#fff"], 48);
    this.burst(this.s.head, ["#fff", "#fff", "#ffd54a"], 18, "UNLOCKED!");
    this.tone(523, 0.12, "triangle", 0.07);
    this.tone(659, 0.12, "triangle", 0.07, undefined, 0.12);
    this.tone(784, 0.25, "triangle", 0.07, undefined, 0.24);
    haptic("win");
    this.emit();
  }

  private burst(cell: number, colors: string[], count: number, text?: string) {
    const p = this.center(cell);
    for (let i = 0; i < count; i++) {
      this.particles.push({
        x: p.x,
        y: p.y,
        vx: rand(-140, 140),
        vy: rand(-240, -40),
        life: 0,
        max: rand(0.5, 0.9),
        color: colors[i % colors.length],
        size: rand(3, 6),
        text: i === 0 ? text : undefined,
      });
    }
  }

  // ---------- update ----------
  private update(dt: number) {
    this.t += dt;
    for (const f of this.quickUnload) f.elapsed += dt;
    this.quickUnload = this.quickUnload.filter(f => f.elapsed < 0.24);
    if (this.unloadVisual) {
      this.unloadVisual.elapsed += dt;
      if (this.unloadVisual.elapsed >= 0.12 * Math.max(1, this.unloadVisual.oldCars.length - this.s.cars.length)) this.unloadVisual = null;
    }
    this.shake = Math.max(0, this.shake - dt * 1.5);
    this.banner = Math.max(0, this.banner - dt);
    this.impactSquash = Math.max(0, this.impactSquash - dt);
    this.settleT = Math.max(0, this.settleT - dt);
    if (this.carPulse.length) this.carPulse = this.carPulse.map((p) => Math.max(0, p - dt));
    for (const [fi, t] of this.fruitPop) {
      if (t < 0.45) this.fruitPop.set(fi, t + dt);
      else this.fruitPop.delete(fi);
    }
    for (const [g, left] of this.gateFlip) {
      if (left <= dt) this.gateFlip.delete(g);
      else this.gateFlip.set(g, left - dt);
    }
    for (const p of this.particles) {
      p.life += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 420 * dt;
    }
    this.particles = this.particles.filter((p) => p.life < p.max);
    for (const c of this.leaving) c.t += dt;
    this.leaving = this.leaving.filter((c) => c.t < 0.7);
    this.appear = this.appear.map((a) => a + dt);
    for (const f of this.flying) f.t += dt;
    this.flying = this.flying.filter((f) => f.t < 0.5);
    if (this.magnetT > 0 && this.phase === "playing") {
      this.magnetT = Math.max(0, this.magnetT - dt);
      if (this.magnetT > 0) this.pullFruit();
      this.notifyMagnet();
    }
    for (const [cell, left] of this.crateShake) {
      if (left <= dt) this.crateShake.delete(cell);
      else this.crateShake.set(cell, left - dt);
    }

    if (this.phase === "playing" && this.sliding) {
      this.syncSlideToAnimation();
      this.acc += dt;
      if (this.acc >= this.moveDur) this.finishSlide();
    } else if (this.phase === "playing") {
      this.acc = 0;
    } else if (this.phase === "crashing") {
      this.crashT += dt;
      if (this.crashT > 0.7) {
        this.phase = "crashed";
        this.emit();
      }
    }
  }

  // ---------- audio ----------
  private unlockAudio() {
    if (this.audio || typeof window === "undefined") return;
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    this.audio = new AC();
    if (this.audio.state === "suspended") this.audio.resume().catch(() => {});
  }

  private tone(f: number, d: number, type: OscillatorType = "sine", vol = 0.06, f2?: number, delay = 0) {
    if (this.muted || !this.audio) return;
    const ac = this.audio;
    const t0 = ac.currentTime + delay;
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t0);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + d);
    g.gain.setValueAtTime(vol, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
    o.connect(g).connect(ac.destination);
    o.start(t0);
    o.stop(t0 + d + 0.02);
  }

  // ---------- layout & rendering ----------
  private layout() {
    const { cols, rows } = this.L;
    const hud = Math.round(clamp(this.H * 0.13, 70, 110));
    // The field uses nearly the full width and most of the height between the HUD and the bottom bar.
    const avW = this.W - 12;
    const avH = this.H - this.safeTop - hud - 40;
    this.cs = Math.max(4, Math.min(avW / cols, avH / rows) * 1.12);
    this.ox = (this.W - this.cs * cols) / 2;
    this.oy = this.safeTop + hud + (avH - this.cs * rows) / 2 + 10;
  }

  private center(c: number) {
    const cols = this.L.cols;
    const x = c % cols;
    const y = Math.floor(c / cols);
    return { x: this.ox + (x + 0.5) * this.cs, y: this.oy + (y + 0.5) * this.cs };
  }

  /** Grass blades drawn once into an offscreen canvas, so the lawn has texture without costing time every frame. */
  private grassTex: HTMLCanvasElement | null = null;
  private grassKey = "";

  private buildGrassTexture() {
    if (typeof document === "undefined") return null;
    const key = `${this.W}x${this.H}@${this.dpr}`;
    if (this.grassTex && this.grassKey === key) return this.grassTex;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(this.W * this.dpr));
    c.height = Math.max(1, Math.round(this.H * this.dpr));
    const g = c.getContext("2d");
    if (!g) return null;
    g.scale(this.dpr, this.dpr);
    // A fixed seed, so the lawn looks the same every time and never flickers.
    let seed = 20261201;
    const r = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    g.lineCap = "round";
    g.lineWidth = 1.3;
    const blades = Math.round((this.W * this.H) / 70);
    for (let i = 0; i < blades; i++) {
      const x = r() * this.W;
      const y = r() * this.H;
      const len = 4 + r() * 7;
      const lean = (r() - 0.5) * 5;
      const roll = r();
      g.strokeStyle = roll < 0.45 ? "rgba(235,255,150,0.30)" : roll < 0.9 ? "rgba(15,85,20,0.26)" : "rgba(255,255,255,0.14)";
      g.beginPath();
      g.moveTo(x, y);
      g.quadraticCurveTo(x + lean * 0.3, y - len * 0.6, x + lean, y - len);
      g.stroke();
    }
    this.grassTex = c;
    this.grassKey = key;
    return c;
  }

  private drawGrass() {
    const { ctx, W, H } = this;
    const g = ctx.createRadialGradient(W / 2, H * 0.45, W * 0.1, W / 2, H * 0.45, Math.max(W, H) * 0.8);
    g.addColorStop(0, "#9aea5c");
    g.addColorStop(0.55, "#74cc3a");
    g.addColorStop(1, "#4b9d26");
    ctx.fillStyle = g;
    ctx.fillRect(-20, -20, W + 40, H + 40);
    const tex = this.buildGrassTexture();
    if (tex) ctx.drawImage(tex, 0, 0, W, H);
    // soft vignette so the lawn frames the maze
    const v = ctx.createRadialGradient(W / 2, H * 0.5, Math.min(W, H) * 0.45, W / 2, H * 0.5, Math.max(W, H) * 0.75);
    v.addColorStop(0, "rgba(0,40,0,0)");
    v.addColorStop(1, "rgba(0,40,0,0.3)");
    ctx.fillStyle = v;
    ctx.fillRect(-20, -20, W + 40, H + 40);
  }

  /** Boards block a road cell. Each shows its coin price, green when the player can afford it. */
  private drawBoards() {
    const { ctx, cs, L } = this;
    for (let c = 0; c < L.cols * L.rows; c++) {
      if (!L.board[c]) continue;
      const p = this.center(c);
      const w = cs * 0.96;
      const h = cs * 0.8;
      // soft drop shadow
      ctx.fillStyle = "rgba(0,0,0,0.3)";
      ctx.beginPath();
      ctx.roundRect(p.x - w / 2 + cs * 0.02, p.y - h / 2 + cs * 0.08, w, h, cs * 0.06);
      ctx.fill();
      // three planks
      for (let i = 0; i < 3; i++) {
        const py = p.y - h / 2 + (i * h) / 3;
        ctx.fillStyle = i % 2 ? "#b87a3a" : "#c98a45";
        ctx.beginPath();
        ctx.roundRect(p.x - w / 2, py, w, h / 3 - cs * 0.02, cs * 0.05);
        ctx.fill();
        ctx.strokeStyle = "#4a2a10";
        ctx.lineWidth = Math.max(1, cs * 0.035);
        ctx.stroke();
        // lit top edge of the plank
        ctx.strokeStyle = "rgba(255,235,190,0.45)";
        ctx.lineWidth = Math.max(1, cs * 0.03);
        ctx.beginPath();
        ctx.moveTo(p.x - w / 2 + cs * 0.06, py + cs * 0.035);
        ctx.lineTo(p.x + w / 2 - cs * 0.06, py + cs * 0.035);
        ctx.stroke();
      }
      // price tag
      const afford = this.coins >= BOARD_COST;
      const tr = cs * 0.27;
      ctx.fillStyle = afford ? "#ffd23a" : "#9a9a9a";
      ctx.beginPath();
      ctx.arc(p.x, p.y, tr, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = afford ? "#a56a00" : "#555";
      ctx.lineWidth = Math.max(1.5, cs * 0.05);
      ctx.stroke();
      ctx.fillStyle = afford ? "#5a3300" : "#333";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `900 ${cs * 0.26}px ${FONT}`;
      ctx.fillText(String(BOARD_COST), p.x, p.y + cs * 0.01);
    }
  }

  /**
   * Bridges. The road over the crossing is an asphalt deck that curves in an S, with a green border and a
   * shadow on the grass. The road underneath shows as dark rounded arches in the grass on either side.
   * The deck runs along the over axis; it starts and ends on the cell edges, so it joins the roads next to it.
   */
  private drawBridgeDecks() {
    const { ctx, cs, L } = this;
    for (let c = 0; c < L.cols * L.rows; c++) {
      const over = L.bridge[c];
      if (over < 0) continue;
      const p = this.center(c);
      const w = cs; // length of the cell along the deck
      const h = cs * 0.74; // asphalt width, same as the roads
      const bend = cs * 0.13; // how far the S-curve sways off the middle
      const curve = (x: number) => Math.sin((x / w) * Math.PI * 2) * bend;
      const edge = (x: number, side: number) => curve(x) + side * (h / 2);

      ctx.save();
      ctx.translate(p.x, p.y);
      if (over === 1) ctx.rotate(Math.PI / 2);

      // the road underneath: dark arches in the grass, one on each side of the deck
      ctx.fillStyle = "#2d3138";
      for (const side of [-1, 1]) {
        const outer = side * (cs * 0.5);
        const inner = side * (h / 2 - cs * 0.01);
        const top = Math.min(outer, inner);
        const bottom = Math.max(outer, inner);
        ctx.beginPath();
        ctx.roundRect(-h / 2, top, h, bottom - top, [cs * 0.3, cs * 0.3, 0, 0]);
        ctx.fill();
      }

      const band = (grow: number, dy: number) => {
        ctx.beginPath();
        for (let i = 0; i <= 24; i++) {
          const x = -w / 2 + (w * i) / 24;
          const y = edge(x, -1) - grow + dy;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let i = 24; i >= 0; i--) {
          const x = -w / 2 + (w * i) / 24;
          ctx.lineTo(x, edge(x, 1) + grow + dy);
        }
        ctx.closePath();
      };

      // green border and shadow, like the road edges
      ctx.fillStyle = "rgba(0,30,0,0.5)";
      band(cs * 0.12, cs * 0.12);
      ctx.fill();
      ctx.fillStyle = "#2f5f22";
      band(cs * 0.13, 0);
      ctx.fill();

      // asphalt deck, a touch lighter than the road so it reads as raised
      ctx.fillStyle = "#4a4f59";
      band(0, 0);
      ctx.fill();

      // a lighter edge on each side of the deck
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = Math.max(1, cs * 0.03);
      for (const side of [-1, 1]) {
        ctx.beginPath();
        for (let i = 0; i <= 24; i++) {
          const x = -w / 2 + (w * i) / 24;
          const y = edge(x, side) - side * cs * 0.04;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  /**
   * Every crossing is a stop. A marker sits in the middle of each one, and the crossing the train is
   * waiting on gets a pulsing ring, so it's clear the train is waiting for the cross.
   */
  private drawDotMarker(p: { x: number; y: number }, cs: number, tint: { fill: string; dark: string } | null, waiting: boolean, pulse: number) {
    const { ctx } = this;
    if (waiting) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, cs * (0.34 + 0.06 * pulse), 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255,213,74,${0.55 + 0.35 * pulse})`;
      ctx.lineWidth = Math.max(3, cs * 0.07);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, cs * (waiting ? 0.2 : 0.13), 0, Math.PI * 2);
    ctx.fillStyle = tint ? tint.fill : waiting ? "#fff3b0" : "rgba(255,255,255,0.9)";
    ctx.fill();
    ctx.strokeStyle = tint ? tint.dark : "#2f6b1e";
    ctx.lineWidth = Math.max(1.5, cs * 0.03);
    ctx.stroke();
  }

  private drawDots() {
    const { cs, L } = this;
    const waitingAt = !this.sliding && this.phase === "playing" ? this.s.head : -1;
    const pulse = 0.5 + 0.5 * Math.sin(this.t * 5);
    const drawn = new Set<number>();
    for (let c = 0; c < L.dot.length; c++) {
      if (L.dot[c] !== 1) continue;
      const station = crateBeside(L, this.s, c);
      if (station >= 0 && activeColor(L, this.s, station) < 0) continue;
      drawn.add(c);
      const tint = station >= 0 ? PALETTE[activeColor(L, this.s, station)] : null;
      this.drawDotMarker(this.center(c), cs, tint, c === waitingAt, pulse);
    }
    // Colored crate dock dots on road beside a crate (not junction stops on bends).
    for (let c = 0; c < L.cols * L.rows; c++) {
      if (drawn.has(c) || L.wall[c] || L.board[c] || L.dot[c] === 1) continue;
      const station = crateBeside(L, this.s, c);
      if (station < 0 || activeColor(L, this.s, station) < 0) continue;
      this.drawDotMarker(this.center(c), cs, PALETTE[activeColor(L, this.s, station)], c === waitingAt, pulse);
    }
  }

  /**
   * Draws the under-pass train only where it can be seen going under a bridge: everywhere outside bridge
   * cells, plus the two tunnel mouths beside each deck. Inside the deck the train is hidden, so its head
   * can't poke out past the deck.
   */
  private clipUnderBridges(draw: () => void) {
    const { ctx, cs, L, ox, oy, W, H } = this;
    const hw = cs * 0.37; // half the width of the deck and the road under it
    const half = cs * 0.5;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    for (let c = 0; c < L.cols * L.rows; c++) {
      if (L.bridge[c] < 0) continue;
      const x0 = ox + (c % L.cols) * cs;
      const y0 = oy + Math.floor(c / L.cols) * cs;
      const cx = x0 + cs / 2;
      const cy = y0 + cs / 2;
      ctx.rect(x0, y0, cs, cs); // cancels the canvas rect inside the cell (evenodd)
      if (L.bridge[c] === 1) {
        // deck runs north-south, so trains pass under it east-west
        ctx.rect(cx - half, cy - hw, half - hw, 2 * hw);
        ctx.rect(cx + hw, cy - hw, half - hw, 2 * hw);
      } else {
        ctx.rect(cx - hw, cy - half, 2 * hw, half - hw);
        ctx.rect(cx - hw, cy + hw, 2 * hw, half - hw);
      }
    }
    ctx.clip("evenodd");
    draw();
    ctx.restore();
  }

  /** A gate fills its whole road cell, with a big arrow for the only direction it lets through. */
  private drawGates() {
    const { ctx, cs, L } = this;
    for (let c = 0; c < L.cols * L.rows; c++) {
      const g = L.gateAt[c];
      if (g < 0) continue;
      const p = this.center(c);
      const open = (L.gateDir[g] + ((this.s.gf >> g) & 1) * 2) % 4;
      const ax = DX[open];
      const ay = DY[open];
      const flip = this.gateFlip.get(g) ?? 0;
      const wobble = flip > 0 ? Math.sin((1 - flip / 0.45) * Math.PI) * cs * 0.08 : 0;
      const pulse = Math.sin(this.t * 9 + g * 1.7) * cs * 0.05;
      const s = cs * 0.92;

      ctx.fillStyle = "#e0b040";
      ctx.strokeStyle = "#7a5300";
      ctx.lineWidth = Math.max(2, cs * 0.06);
      ctx.beginPath();
      ctx.roundRect(p.x - s / 2, p.y - s / 2, s, s, cs * 0.16);
      ctx.fill();
      ctx.stroke();

      // arrow: a wide head with a short shaft, filling most of the block
      const px = -ay;
      const py = ax;
      ctx.fillStyle = "#fff6c8";
      ctx.beginPath();
      const lead = 0.34 + pulse / cs + wobble / cs;
      ctx.moveTo(p.x + ax * cs * lead, p.y + ay * cs * lead);
      ctx.lineTo(p.x + ax * cs * 0.02 + px * cs * 0.3, p.y + ay * cs * 0.02 + py * cs * 0.3);
      ctx.lineTo(p.x + ax * cs * 0.02 + px * cs * 0.12, p.y + ay * cs * 0.02 + py * cs * 0.12);
      ctx.lineTo(p.x - ax * cs * 0.3 + px * cs * 0.12, p.y - ay * cs * 0.3 + py * cs * 0.12);
      ctx.lineTo(p.x - ax * cs * 0.3 - px * cs * 0.12, p.y - ay * cs * 0.3 - py * cs * 0.12);
      ctx.lineTo(p.x + ax * cs * 0.02 - px * cs * 0.12, p.y + ay * cs * 0.02 - py * cs * 0.12);
      ctx.lineTo(p.x + ax * cs * 0.02 - px * cs * 0.3, p.y + ay * cs * 0.02 - py * cs * 0.3);
      ctx.closePath();
      ctx.fill();
    }
  }

  /** Cell under a point in CSS pixels relative to the canvas, or -1. */
  cellAt(x: number, y: number): number {
    const cx = Math.floor((x - this.ox) / this.cs);
    const cy = Math.floor((y - this.oy) / this.cs);
    if (cx < 0 || cy < 0 || cx >= this.L.cols || cy >= this.L.rows) return -1;
    return cy * this.L.cols + cx;
  }

  /** True when a board blocks this cell. */
  hasBoard(cell: number): boolean {
    return cell >= 0 && this.L.board[cell] === 1;
  }

  /** Remove a board. The caller charges the coins. */
  unblock(cell: number): boolean {
    if (this.phase !== "playing" || !this.hasBoard(cell)) return false;
    // Boards sit on passages that are walls in the level data, so removing one opens the wall too.
    this.L.board[cell] = 0;
    this.L.wall[cell] = 0;
    computeDots(this.L);
    this.clearUndo();
    this.burst(cell, ["#c98a45", "#ffd23a", "#fff"], 14);
    this.tone(330, 0.1, "square", 0.05, 660);
    haptic("thud");
    return true;
  }

  /** Coins the player has, so boards can show whether they are affordable. */
  setCoins(n: number) {
    this.coins = n;
  }

  /** Shuffle: every fruit still on the board moves to a new open cell, and the colors are shuffled too. */
  shuffle(rnd: () => number = Math.random): boolean {
    if (this.phase !== "playing") return false;
    const { cols, rows, wall, crateAt, gateAt, bridge, board, fruitIdx, fruitColor } = this.L;
    const remaining: number[] = [];
    for (let i = 0; i < fruitColor.length; i++) if (this.s.mask & (1 << i)) remaining.push(i);
    if (!remaining.length) return false;

    const occupied = new Set<number>([this.s.head, ...this.s.body]);
    const free: number[] = [];
    for (let c = 0; c < cols * rows; c++) {
      if (wall[c] || board[c] || crateAt[c] >= 0 || gateAt[c] >= 0 || bridge[c] >= 0 || occupied.has(c)) continue;
      free.push(c);
    }
    if (free.length < remaining.length) return false;

    const shuffleInPlace = <T>(arr: T[]) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    };
    const cells = shuffleInPlace(free).slice(0, remaining.length);
    const colors = shuffleInPlace(remaining.map((i) => fruitColor[i]));

    fruitIdx.fill(-1);
    remaining.forEach((i, j) => {
      fruitIdx[cells[j]] = i;
      fruitColor[i] = colors[j];
    });
    this.clearUndo();
    haptic("shuffle");
    return true;
  }

  private drawRoads() {
    const { ctx, cs, L, ox, oy } = this;
    const { cols, rows, wall } = L;
    const cx = (c: number) => ox + ((c % cols) + 0.5) * cs;
    const cy = (c: number) => oy + (Math.floor(c / cols) + 0.5) * cs;
    const floor = (c: number) => !wall[c];

    // Raised candy look: a drop shadow on the grass, the hedge border, a lit asphalt rim, then the asphalt.
    // Each pass is opaque and shifted a little, so overlapping pieces never darken each other.
    for (const [width, color, dy] of [
      [cs * 0.92, "#3a7326", cs * 0.07],
      [cs * 0.92, "#2f5f22", 0],
      [cs * 0.74, "#5a606b", -cs * 0.015],
      [cs * 0.7, "#3f434c", cs * 0.01],
    ] as const) {
      ctx.save();
      ctx.translate(0, dy);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let c = 0; c < cols * rows; c++) {
        if (!floor(c)) continue;
        const x = c % cols;
        if (x + 1 < cols && floor(c + 1)) {
          ctx.moveTo(cx(c), cy(c));
          ctx.lineTo(cx(c + 1), cy(c + 1));
        }
        if (c + cols < cols * rows && floor(c + cols)) {
          ctx.moveTo(cx(c), cy(c));
          ctx.lineTo(cx(c + cols), cy(c + cols));
        }
      }
      ctx.stroke();
      ctx.fillStyle = color;
      for (let c = 0; c < cols * rows; c++) {
        if (!floor(c)) continue;
        ctx.beginPath();
        ctx.arc(cx(c), cy(c), width / 2, 0, Math.PI * 2);
        ctx.fill();
        // Fill the square between four touching floor cells so no hole shows in open areas.
        if (c % cols < cols - 1 && c + cols + 1 < cols * rows && floor(c + 1) && floor(c + cols) && floor(c + cols + 1)) {
          ctx.fillRect(cx(c), cy(c), cs, cs);
        }
      }
      ctx.restore();
    }
  }

  /**
   * Grass-only trim: remove a one-cell cap spill outside a dead end without infinite half-planes
   * that could empty the clip region for the whole train (stacked with bridge clips).
   */
  private clipGrassOutsideDeadEnd(cell: number, intoTrackDir: number) {
    const { ctx, cs, ox, oy, W, H } = this;
    const cols = this.L.cols;
    const x = cell % cols;
    const y = Math.floor(cell / cols);
    const x0 = ox + x * cs;
    const y0 = oy + y * cs;
    const spill = (intoTrackDir + 2) % 4;
    const pad = cs * 1.05;
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    if (spill === 0) ctx.rect(x0 - pad, y0 - pad, cs + 2 * pad, pad);
    else if (spill === 2) ctx.rect(x0 - pad, y0 + cs, cs + 2 * pad, pad);
    else if (spill === 1) ctx.rect(x0 + cs, y0 - pad, pad, cs + 2 * pad);
    else ctx.rect(x0 - pad, y0 - pad, pad, cs + 2 * pad);
    ctx.clip("evenodd");
  }

  private deadEndClipCount(cur: number[]) {
    if (cur.length < 2) return 0;
    let n = 0;
    const tail = cur[cur.length - 1]!;
    const prev = cur[cur.length - 2]!;
    const tailInto = this.cellStepDir(prev, tail);
    if (tailInto !== null && !this.hasFloorNeighbor(tail, tailInto)) n++;
    const head = cur[0]!;
    const neck = cur[1]!;
    const headInto = this.cellStepDir(neck, head);
    if (headInto !== null && !this.hasFloorNeighbor(head, headInto)) n++;
    return n;
  }

  private clipTrainAtDeadEnds(cur: number[]) {
    if (cur.length < 2) return;
    const tail = cur[cur.length - 1]!;
    const prev = cur[cur.length - 2]!;
    const tailInto = this.cellStepDir(prev, tail);
    if (tailInto !== null && !this.hasFloorNeighbor(tail, tailInto)) {
      this.clipGrassOutsideDeadEnd(tail, tailInto);
    }
    const head = cur[0]!;
    const neck = cur[1]!;
    const headInto = this.cellStepDir(neck, head);
    if (headInto !== null && !this.hasFloorNeighbor(head, headInto)) {
      this.clipGrassOutsideDeadEnd(head, headInto);
    }
  }

  /** Fruit ball. ring = true adds a white outline and a drop shadow so it pops on the dark road. */
  private fruitBall(x: number, y: number, r: number, k: number, ring = false) {
    const { ctx } = this;
    const col = PALETTE[k];
    if (ring) {
      // soft ground shadow only, no outline
      ctx.fillStyle = "rgba(0,0,0,0.4)";
      ctx.beginPath();
      ctx.ellipse(x + r * 0.06, y + r * 0.84, r * 0.82, r * 0.28, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    void col;
    let drawR = r;
    if (k === 0) drawR = r * 1.16;
    if (k === 5) drawR = r * 1.22;
    if (k === 6) drawR = r * 1.32;
    this.fruitShape(x, y, drawR, k);
  }

  /** Radial fill for a fruit body, lit from the upper left. */
  private fruitFill(x: number, y: number, r: number, light: string, mid: string, dark: string) {
    const g = this.ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.08, x, y, r * 1.1);
    g.addColorStop(0, light);
    g.addColorStop(0.45, mid);
    g.addColorStop(1, dark);
    this.ctx.fillStyle = g;
  }

  private leaf(x: number, y: number, size: number, angle: number) {
    const { ctx } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    const g = ctx.createLinearGradient(0, -size * 0.4, size, size * 0.4);
    g.addColorStop(0, "#7ddc4a");
    g.addColorStop(1, "#2f9a2a");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(size * 0.55, -size * 0.6, size * 1.1, 0);
    ctx.quadraticCurveTo(size * 0.55, size * 0.6, 0, 0);
    ctx.fill();
    ctx.strokeStyle = "rgba(20,80,20,0.55)";
    ctx.lineWidth = Math.max(1, size * 0.07);
    ctx.beginPath();
    ctx.moveTo(size * 0.05, 0);
    ctx.lineTo(size * 0.95, 0);
    ctx.stroke();
    ctx.restore();
  }

  private stem(x1: number, y1: number, x2: number, y2: number, w: number) {
    const { ctx } = this;
    ctx.strokeStyle = "#6b3f1a";
    ctx.lineCap = "round";
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  /** Candy gloss: a soft highlight, a crisp dot, and a faint bounce of light along the lower edge. */
  private shine(x: number, y: number, r: number) {
    const { ctx } = this;
    const hx = x - r * 0.38;
    const hy = y - r * 0.42;
    const g = ctx.createRadialGradient(hx, hy, 0, hx, hy, r * 0.36);
    g.addColorStop(0, "rgba(255,255,255,0.95)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(hx, hy, r * 0.32, r * 0.21, -0.7, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.beginPath();
    ctx.arc(x - r * 0.1, y - r * 0.62, r * 0.055, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = r * 0.1;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(x, y + r * 0.05, r * 0.68, Math.PI * 0.22, Math.PI * 0.68);
    ctx.stroke();
  }

  /** Glitter ring for the rare golden fruit. */
  private goldenGlimmer(x: number, y: number, r: number) {
    const { ctx } = this;
    const spin = this.t * 2.2;
    for (let i = 0; i < 6; i++) {
      const a = spin + (i * Math.PI) / 3;
      ctx.fillStyle = i % 2 === 0 ? "rgba(255,248,180,0.95)" : "rgba(255,210,80,0.75)";
      ctx.beginPath();
      ctx.arc(x + Math.cos(a) * r * 0.95, y + Math.sin(a) * r * 0.95, r * 0.11, 0, Math.PI * 2);
      ctx.fill();
    }
    const g = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 1.25);
    g.addColorStop(0, "rgba(255,255,255,0.55)");
    g.addColorStop(1, "rgba(255,215,80,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.2, 0, Math.PI * 2);
    ctx.fill();
  }

  /** Three-banana bunch — upright like the carrot: slight tilt, greens on top, tips down. */
  private drawBananaBunch(x: number, y: number, r: number) {
    const { ctx } = this;
    const col = PALETTE[5];
    const edge = "rgba(0,0,0,0.35)";

    const drawOne = (ox: number, oy: number, rot: number, scale: number, bulge: number) => {
      ctx.save();
      ctx.translate(ox * r, oy * r);
      ctx.rotate(rot);
      ctx.scale(scale, scale);

      const bananaPath = () => {
        ctx.beginPath();
        ctx.moveTo(-r * 0.76, r * 0.06);
        ctx.bezierCurveTo(-r * 0.34, -r * 0.36, r * 0.36, -r * 0.32, r * 0.9, -r * 0.06);
        ctx.bezierCurveTo(r * 0.62, r * (0.48 + bulge), r * 0.08, r * (0.62 + bulge), -r * 0.76, r * 0.06);
        ctx.closePath();
      };

      this.fruitFill(-r * 0.08, r * 0.05, r * 1.05, "#fff6a8", col.fill, col.dark);
      bananaPath();
      ctx.fill();
      ctx.strokeStyle = edge;
      ctx.lineWidth = Math.max(1, r * 0.07);
      ctx.lineJoin = "round";
      ctx.stroke();

      ctx.strokeStyle = "rgba(150,95,0,0.38)";
      ctx.lineWidth = Math.max(0.8, r * 0.04);
      ctx.beginPath();
      ctx.moveTo(-r * 0.58, r * 0.02);
      ctx.bezierCurveTo(-r * 0.18, -r * 0.14, r * 0.32, -r * 0.12, r * 0.72, -r * 0.04);
      ctx.stroke();

      ctx.fillStyle = "rgba(255,255,255,0.55)";
      ctx.beginPath();
      ctx.ellipse(r * 0.05, -r * 0.14, r * 0.18, r * 0.06, -0.2, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = col.dark;
      ctx.beginPath();
      ctx.arc(r * 0.92, -r * 0.02, r * 0.06, 0, Math.PI * 2);
      ctx.fill();

      ctx.restore();
    };

    // Horizontal bunch rotated upright; same slight tilt as the carrot body (0.08 rad).
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-Math.PI / 2 + 0.08);
    ctx.translate(0, r * 0.14);

    drawOne(-0.05, -0.18, -0.1, 0.86, 0.02);
    drawOne(0.08, -0.12, 0.05, 0.9, 0.04);
    drawOne(0, 0.1, 0.12, 1, 0.08);

    ctx.restore();

    const topY = y - r * 0.86;
    for (const a of [-2.35, -1.75, -1.15, -0.55, 0.05, 0.55]) {
      this.leaf(x + Math.cos(a) * r * 0.06, topY, r * 0.52, a);
    }
    ctx.fillStyle = "#2f9a2a";
    ctx.beginPath();
    ctx.arc(x, topY + r * 0.08, r * 0.14, 0, Math.PI * 2);
    ctx.fill();
  }

  /** 0 carrot … 5 banana, 6 watermelon, 7 golden. */
  private fruitShape(x: number, y: number, r: number, k: number) {
    const { ctx } = this;
    const edge = "rgba(0,0,0,0.35)";
    ctx.lineWidth = Math.max(1, r * 0.07);
    ctx.strokeStyle = edge;
    ctx.lineJoin = "round";
    const col = PALETTE[k] ?? PALETTE[GOLDEN_FRUIT];

    if (k === 0) {
      // Carrot — wide bulb + long tip; greens upright so it reads on tiny train cars.
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(0.08);
      this.fruitFill(0, r * 0.08, r * 1.15, "#ffd080", "#ff7c1a", "#b84f0a");
      ctx.beginPath();
      ctx.moveTo(0, r * 1.02);
      ctx.quadraticCurveTo(r * 0.42, r * 0.62, r * 0.34, r * 0.12);
      ctx.quadraticCurveTo(r * 0.3, -r * 0.38, r * 0.14, -r * 0.62);
      ctx.quadraticCurveTo(r * 0.06, -r * 0.78, 0, -r * 0.82);
      ctx.quadraticCurveTo(-r * 0.06, -r * 0.78, -r * 0.14, -r * 0.62);
      ctx.quadraticCurveTo(-r * 0.3, -r * 0.38, -r * 0.34, r * 0.12);
      ctx.quadraticCurveTo(-r * 0.42, r * 0.62, 0, r * 1.02);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(70,32,0,0.7)";
      ctx.lineWidth = Math.max(1.5, r * 0.11);
      ctx.stroke();
      ctx.strokeStyle = "rgba(140,55,0,0.45)";
      ctx.lineWidth = Math.max(1, r * 0.06);
      ctx.lineCap = "round";
      for (const ty of [0.05, 0.38, 0.68]) {
        const halfW = r * (0.34 - ty * 0.18);
        ctx.beginPath();
        ctx.moveTo(-halfW, ty * r);
        ctx.lineTo(halfW, ty * r);
        ctx.stroke();
      }
      ctx.restore();
      const topY = y - r * 0.86;
      for (const a of [-2.35, -1.75, -1.15, -0.55, 0.05, 0.55]) {
        this.leaf(x + Math.cos(a) * r * 0.06, topY, r * 0.58, a);
      }
      ctx.fillStyle = "#2f9a2a";
      ctx.beginPath();
      ctx.arc(x, topY + r * 0.08, r * 0.14, 0, Math.PI * 2);
      ctx.fill();
    } else if (k === 1) {
      const R = r * 0.88;
      this.fruitFill(x, y, R, "#a9c4ff", col.fill, col.dark);
      ctx.beginPath();
      ctx.arc(x, y + r * 0.05, R, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#13296b";
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI) / 5;
        const rad = i % 2 === 0 ? r * 0.26 : r * 0.11;
        const px = x + Math.cos(ang) * rad;
        const py = y - r * 0.28 + Math.sin(ang) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
    } else if (k === 2) {
      ctx.beginPath();
      ctx.moveTo(x, y - r * 0.55);
      ctx.bezierCurveTo(x + r * 0.35, y - r * 0.92, x + r * 1.0, y - r * 0.55, x + r * 0.92, y + r * 0.15);
      ctx.bezierCurveTo(x + r * 0.85, y + r * 0.75, x + r * 0.4, y + r * 1.0, x, y + r * 0.84);
      ctx.bezierCurveTo(x - r * 0.4, y + r * 1.0, x - r * 0.85, y + r * 0.75, x - r * 0.92, y + r * 0.15);
      ctx.bezierCurveTo(x - r * 1.0, y - r * 0.55, x - r * 0.35, y - r * 0.92, x, y - r * 0.55);
      ctx.closePath();
      this.fruitFill(x, y, r, "#ff8a8a", col.fill, col.dark);
      ctx.fill();
      ctx.stroke();
      this.stem(x, y - r * 0.5, x + r * 0.1, y - r * 0.98, r * 0.13);
      this.leaf(x + r * 0.08, y - r * 0.8, r * 0.58, -0.55);
    } else if (k === 3) {
      // green apple — squat round silhouette
      ctx.beginPath();
      ctx.moveTo(x, y - r * 0.62);
      ctx.bezierCurveTo(x + r * 0.55, y - r * 0.95, x + r * 0.98, y - r * 0.35, x + r * 0.88, y + r * 0.2);
      ctx.bezierCurveTo(x + r * 0.82, y + r * 0.88, x - r * 0.82, y + r * 0.88, x - r * 0.88, y + r * 0.2);
      ctx.bezierCurveTo(x - r * 0.98, y - r * 0.35, x - r * 0.55, y - r * 0.95, x, y - r * 0.62);
      ctx.closePath();
      this.fruitFill(x, y, r, "#b8f0a0", col.fill, col.dark);
      ctx.fill();
      ctx.stroke();
      this.stem(x, y - r * 0.55, x + r * 0.06, y - r * 0.92, r * 0.11);
      this.leaf(x + r * 0.12, y - r * 0.82, r * 0.52, -0.35);
    } else if (k === 4) {
      // grapes — purple cluster
      const pts: [number, number, number][] = [
        [0, -0.35, 0.28],
        [-0.32, -0.1, 0.26],
        [0.32, -0.1, 0.26],
        [-0.2, 0.28, 0.24],
        [0.2, 0.28, 0.24],
        [0, 0.55, 0.22],
      ];
      for (const [dx, dy, rad] of pts) {
        this.fruitFill(x + dx * r, y + dy * r, r * rad, "#d4b8ff", col.fill, col.dark);
        ctx.beginPath();
        ctx.arc(x + dx * r, y + dy * r, r * rad, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      this.stem(x, y - r * 0.55, x, y - r * 0.78, r * 0.1);
      this.leaf(x, y - r * 0.72, r * 0.48, -0.2);
    } else if (k === 5) {
      this.drawBananaBunch(x, y, r);
    } else if (k === 6) {
      // watermelon — curved slice with rind, pith, flesh
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.12);
      const pivotY = r * 0.45;
      const outer = r * 1.05;
      const inner = r * 0.62;
      const a0 = Math.PI * 1.12;
      const a1 = Math.PI * 1.88;

      ctx.fillStyle = "#2fa85c";
      ctx.beginPath();
      ctx.arc(0, pivotY, outer, a0, a1);
      ctx.lineTo(0, pivotY - inner * 0.12);
      ctx.closePath();
      ctx.fill();

      this.fruitFill(0, pivotY, inner, "#ff9bb8", col.fill, col.dark);
      ctx.beginPath();
      ctx.arc(0, pivotY, inner, a0 + 0.05, a1 - 0.05);
      ctx.lineTo(0, pivotY - inner * 0.05);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "rgba(80,0,35,0.55)";
      for (const [ang, dist] of [
        [1.35, 0.35],
        [1.48, 0.5],
        [1.62, 0.38],
        [1.75, 0.55],
        [1.58, 0.68],
      ]) {
        const sx = Math.cos(ang) * dist * inner;
        const sy = pivotY + Math.sin(ang) * dist * inner;
        ctx.beginPath();
        ctx.ellipse(sx, sy, r * 0.05, r * 0.07, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    } else if (k === GOLDEN_FRUIT) {
      const outer = r * 0.98;
      const inner = r * 0.38;
      this.fruitFill(x, y, outer, "#fff9c8", col.fill, "#e8b020");
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const rad = i % 2 === 0 ? outer : inner;
        const px = x + Math.cos(a) * rad;
        const py = y + Math.sin(a) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.35)";
      ctx.beginPath();
      for (let i = 0; i < 5; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
        const px = x + Math.cos(a) * outer * 0.55;
        const py = y + Math.sin(a) * outer * 0.55;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      this.goldenGlimmer(x, y, r);
    }

    if (fruitUsesShine(k)) this.shine(x, y, r);
  }

  /** Fruit delivered into station i's current crate. */
  private got(i: number) {
    return (this.s.dl >> (4 * i)) & 15;
  }

  /** Fruit delivered across every crate, finished ones included. */
  private gotTotal() {
    let n = 0;
    for (let i = 0; i < this.L.stationCell.length; i++) {
      const finished = Math.min((this.s.sq >> (3 * i)) & 7, this.L.stationColors[i].length);
      n += finished * CRATE_CAP + this.got(i);
    }
    return n;
  }

  /** The level is over when every crate has been filled and replaced. */
  private done() {
    for (let i = 0; i < this.L.stationCell.length; i++) if (activeColor(this.L, this.s, i) >= 0) return false;
    return true;
  }

  /** Distinct fruit colors still waiting in crate queues (current crate and any not yet reached). */
  private remainingCrateColors(): number[] {
    const seen = new Set<number>();
    const L = this.L;
    for (let station = 0; station < L.stationColors.length; station++) {
      const idx = (this.s.sq >> (3 * station)) & 7;
      const q = L.stationColors[station];
      for (let j = idx; j < q.length; j++) {
        const k = q[j];
        if (k >= 0 && k < FRUIT_COUNT) seen.add(k);
      }
    }
    return [...seen];
  }

  /** Fruit types currently sitting on the road (not yet eaten). */
  private colorsOnField(): Set<number> {
    const set = new Set<number>();
    const mask = this.s.mask;
    for (let i = 0; i < this.L.fruitColor.length; i++) {
      if (mask & (1 << i)) set.add(this.L.fruitColor[i]);
    }
    return set;
  }

  private shuffleInPlace(arr: number[]) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  /**
   * Mix urgent crate colors with colors still needed from remaining crates.
   * Each batch includes at least one of each color still in a crate queue (not already on the field),
   * then 4–5 urgent active-crate colors, then random picks from those remaining colors.
   */
  private buildRefillPool(batch: number): number[] {
    const L = this.L;
    const mask = this.s.mask;
    const need: number[] = Array(FRUIT_COUNT).fill(0);
    for (let i = 0; i < L.stationCell.length; i++) {
      const k = activeColor(L, this.s, i);
      if (k >= 0) need[k] += CRATE_CAP - this.got(i);
    }
    for (const c of this.s.cars) if (c >= 0 && c < FRUIT_COUNT) need[c]--;
    for (let i = 0; i < L.fruitColor.length; i++) if (mask & (1 << i)) need[L.fruitColor[i]]--;

    const needPool: number[] = [];
    need.forEach((n, k) => {
      for (let j = 0; j < n; j++) needPool.push(k);
    });
    const crateColors = this.remainingCrateColors();
    if (!needPool.length && !crateColors.length) return [];

    const pool: number[] = [];
    const onField = this.colorsOnField();
    const cover = crateColors.filter((k) => !onField.has(k));
    this.shuffleInPlace(cover);
    for (let i = 0; i < Math.min(cover.length, batch); i++) pool.push(cover[i]);

    this.shuffleInPlace(needPool);
    const urgentWant = needPool.length
      ? Math.min(
          needPool.length,
          MIN_URGENT_FIELD_FRUIT + Math.floor(Math.random() * (MAX_URGENT_FIELD_FRUIT - MIN_URGENT_FIELD_FRUIT + 1)),
        )
      : 0;
    const urgent = Math.min(batch - pool.length, urgentWant);
    pool.push(...needPool.slice(0, urgent));

    while (pool.length < batch) {
      if (crateColors.length) {
        pool.push(crateColors[Math.floor(Math.random() * crateColors.length)]);
      } else if (needPool.length) {
        pool.push(needPool[pool.length % needPool.length]);
      } else break;
    }
    this.shuffleInPlace(pool);
    return pool.slice(0, batch);
  }

  /**
   * New fruit appears on the field in batches of at least 10. A batch is added when the field is empty
   * (a regeneration), and at the start of a level if it has fewer than 10 fruit.
   */
  private refill(start = false) {
    const L = this.L;
    const mask = this.s.mask;
    const on = popcount(mask);
    if (start ? on >= MIN_FIELD_FRUIT : on !== 0) return;

    // Only cells the train can reach over open road, so new fruit is never stuck behind a board.
    const reach = new Uint8Array(L.cols * L.rows);
    const queue = [L.start];
    reach[L.start] = 1;
    while (queue.length) {
      const c = queue.pop()!;
      const x = c % L.cols;
      const y = (c - x) / L.cols;
      for (let d = 0; d < 4; d++) {
        const nx = x + DX[d];
        const ny = y + DY[d];
        if (nx < 0 || ny < 0 || nx >= L.cols || ny >= L.rows) continue;
        const n = ny * L.cols + nx;
        if (reach[n] || L.wall[n] || L.board[n]) continue;
        reach[n] = 1;
        queue.push(n);
      }
    }

    const occupied = new Set<number>([this.s.head, ...this.s.body]);
    const free: number[] = [];
    for (let c = 0; c < L.cols * L.rows; c++) {
      if (!reach[c] || L.wall[c] || L.board[c] || L.gateAt[c] >= 0 || L.bridge[c] >= 0 || occupied.has(c)) continue;
      if (L.dot[c] === 1) continue; // keep junction dots clear for stops
      if (L.fruitIdx[c] >= 0 && (mask & (1 << L.fruitIdx[c]))) continue;
      free.push(c);
    }
    for (let i = free.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [free[i], free[j]] = [free[j], free[i]];
    }

    const palette = this.remainingCrateColors().length;
    const batchTarget = Math.max(
      Math.max(MIN_FIELD_FRUIT - on, MIN_FIELD_FRUIT + Math.floor(Math.random() * 5)),
      palette,
    );
    const pool = this.buildRefillPool(Math.min(batchTarget, free.length));
    if (!pool.length) return;
    const batch = Math.min(pool.length, free.length, batchTarget);
    if (batch <= 0) return;

    if (!start) {
      // Empty field: start the fruit list over.
      L.fruitIdx.fill(-1);
      L.fruitColor.length = 0;
    }
    let newMask = start ? mask : 0;
    const spawnFrom = L.fruitColor.length;
    for (let i = 0; i < batch; i++) {
      const idx = L.fruitColor.length;
      if (idx >= 31) break;
      L.fruitColor.push(pool[i]);
      L.fruitIdx[free[i]] = idx;
      newMask |= 1 << idx;
      if (!start) this.burst(free[i], [PALETTE[pool[i]].fill, "#fff"], 6);
    }
    this.s = { ...this.s, mask: newMask };
    if (!start && batch > 0) this.primeFruitSpawn(spawnFrom);
    this.tone(880, 0.1, "triangle", 0.04, 1180);
  }

  /** An open-top crate holding up to 9 fruit. Every fruit dropped in is drawn inside it. */
  /** The next colors this station will show after the current one, up to two. */
  private upcomingColors(station: number): number[] {
    const idx = (this.s.sq >> (3 * station)) & 7;
    return this.L.stationColors[station].slice(idx + 1, idx + 3);
  }

  /**
   * Crates stacked under the one on top: wooden slabs peeking out below it, each with the color
   * stripe of the crate waiting in that layer. The deepest layer is drawn first.
   */
  private drawCrateStack(cell: number, colors: number[]) {
    const { ctx, cs } = this;
    const p = this.center(cell);
    const s = cs * 1.06;
    const x = p.x - s / 2;
    const y = p.y - s * 0.5;
    const off = cs * 0.26; // how far each crate in the stack sits below the one above it
    const wood = "#c98a45";
    const woodDark = "#4a2a10";
    // one shadow under the whole stack
    ctx.fillStyle = "rgba(0,40,0,0.35)";
    ctx.beginPath();
    ctx.ellipse(p.x, y + colors.length * off + s * 0.97, s * 0.52, s * 0.14, 0, 0, Math.PI * 2);
    ctx.fill();
    for (let j = colors.length; j >= 1; j--) {
      const top = y + j * off;
      ctx.fillStyle = wood;
      ctx.beginPath();
      ctx.roundRect(x, top, s, s * 0.92, s * 0.12);
      ctx.fill();
      ctx.strokeStyle = woodDark;
      ctx.lineWidth = Math.max(2, cs * 0.05);
      ctx.stroke();
      // color stripe of the crate in this layer, on the part that shows below the crate above it
      ctx.fillStyle = PALETTE[colors[j - 1]].fill;
      ctx.beginPath();
      ctx.roundRect(x + s * 0.04, top + s * 0.92 - cs * 0.1, s * 0.92, cs * 0.06, cs * 0.02);
      ctx.fill();
    }
  }

  private drawCrate(cell: number, k: number, count: number, scale = 1, alpha = 1, shadow = true) {
    const { ctx, cs } = this;
    const p = this.center(cell);
    if (scale <= 0 || alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(p.x, p.y);
    ctx.scale(scale, scale);
    const wobble = this.crateShake.get(cell) ?? 0;
    if (wobble > 0) {
      const u = wobble / 0.4;
      ctx.translate(Math.sin(u * 24) * cs * 0.09 * u, Math.cos(u * 18) * cs * 0.04 * u);
    }
    ctx.translate(-p.x, -p.y);
    const col = PALETTE[k];
    const s = cs * 1.06;
    const x = p.x - s / 2;
    const y = p.y - s * 0.5;
    const wood = "#c98a45";
    const woodDark = "#4a2a10";
    // soft shadow on the grass (a stack draws its own shadow underneath)
    if (shadow) {
      ctx.fillStyle = "rgba(0,40,0,0.35)";
      ctx.beginPath();
      ctx.ellipse(p.x, y + s * 0.97, s * 0.52, s * 0.14, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    // back of the crate with an open top: wooden rim around a dark inside
    ctx.fillStyle = wood;
    ctx.beginPath();
    ctx.roundRect(x, y, s, s * 0.92, s * 0.12);
    ctx.fill();
    ctx.strokeStyle = woodDark;
    ctx.lineWidth = Math.max(2, cs * 0.05);
    ctx.stroke();
    ctx.fillStyle = "#3a210c";
    ctx.beginPath();
    ctx.roundRect(x + s * 0.06, y + s * 0.05, s * 0.88, s * 0.6, s * 0.08);
    ctx.fill();
    // fruit piled in the open top, same look as on the field. They fill from the front row first.
    const r = s * 0.155;
    for (let row = 0; row < 3; row++) {
      for (let c = 0; c < 3; c++) {
        if ((2 - row) * 3 + c >= count) continue;
        const fx = p.x + (c - 1) * s * 0.3;
        const hop = wobble > 0 ? Math.sin((1 - wobble / 0.4) * Math.PI) * s * (0.05 + (2 - row) * 0.035) : 0;
        const fy = y + s * (0.2 + row * 0.13) - hop;
        this.fruitBall(fx, fy, r * (1 + hop / s), k, false);
      }
    }
    // front panel of the crate, covering the bottom of the fruit
    ctx.fillStyle = wood;
    ctx.beginPath();
    ctx.roundRect(x, y + s * 0.52, s, s * 0.4, [s * 0.04, s * 0.04, s * 0.12, s * 0.12]);
    ctx.fill();
    ctx.strokeStyle = woodDark;
    ctx.lineWidth = Math.max(2, cs * 0.05);
    ctx.stroke();
    // plank line and the crate's color stripe along the top edge of the panel
    ctx.strokeStyle = "rgba(74,42,16,0.4)";
    ctx.lineWidth = Math.max(1, cs * 0.03);
    ctx.beginPath();
    ctx.moveTo(x + s * 0.06, y + s * 0.78);
    ctx.lineTo(x + s * 0.94, y + s * 0.78);
    ctx.stroke();
    ctx.fillStyle = col.fill;
    ctx.beginPath();
    ctx.roundRect(x, y + s * 0.52, s, s * 0.1, [s * 0.04, s * 0.04, 0, 0]);
    ctx.fill();
    ctx.strokeStyle = col.dark;
    ctx.lineWidth = Math.max(1.5, cs * 0.035);
    ctx.stroke();
    // how many fruit are inside, out of 9
    ctx.font = `800 ${Math.round(s * 0.2)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = Math.max(2, s * 0.05);
    ctx.strokeStyle = woodDark;
    ctx.fillStyle = "#fff";
    ctx.strokeText(`${count}/${CRATE_CAP}`, p.x, y + s * 0.77);
    ctx.fillText(`${count}/${CRATE_CAP}`, p.x, y + s * 0.77);
    ctx.restore();
  }

  /** 0 = moving horizontally, 1 = vertically (matches bridge deck axis). */
  private travelAxisAt(i: number, cur: number[]): number {
    const cols = this.L.cols;
    const sameRow = (a: number, b: number) => Math.floor(a / cols) === Math.floor(b / cols);
    const cell = cur[i]!;
    let prev: number;
    if (i > 0 && this.cellStepDir(cur[i - 1]!, cell) !== null) prev = cur[i - 1]!;
    else if (cur.length > 1 && this.cellStepDir(cur[1]!, cell) !== null) prev = cur[1]!;
    else prev = this.prevPath[0] ?? cell;
    if (prev !== cell) return sameRow(prev, cell) ? 0 : 1;
    return this.dir % 2 === 1 ? 0 : 1;
  }

  /** Is part i passing UNDER a bridge deck (logical fallback draw only). */
  private isUnder(cur: number[], i: number, vis?: { x: number; y: number }[]): boolean {
    let cell = cur[i]!;
    if (vis?.[i]) {
      const at = this.cellAt(vis[i]!.x, vis[i]!.y);
      if (at >= 0) cell = at;
    }
    const over = this.L.bridge[cell];
    if (over < 0) return false;
    return this.travelAxisAt(i, cur) !== over;
  }

  private planTrainDraw(pass: "under" | "over", flags: RenderDebugFlags) {
    const logicalPath = this.path(this.s);
    const headT = this.headSlideT();
    const bridges: number[] = [];
    for (let c = 0; c < this.L.bridge.length; c++) {
      if (this.L.bridge[c]! >= 0) bridges.push(c);
    }
    const expectedLinks = Math.max(0, logicalPath.length - 1);

    if (flags.rawGeometry || flags.noInterp) {
      const cur = logicalPath;
      const vis = cur.map((c) => this.center(c));
      const L = cur.length;
      const under = cur.map((_, i) => this.isUnder(cur, i, vis));
      const drawing = pass === "under";
      const links: number[] = [];
      for (let i = 1; i < L; i++) {
        const linkUnder = under[i - 1]! || under[i]!;
        if (linkUnder === drawing) links.push(i);
      }
      const headOnPass = L >= 1 && under[0] === drawing;
      return {
        logicalPath,
        cur,
        topo: cur,
        vis,
        under,
        links,
        L,
        drawDir: this.dir,
        headOnPass,
        drawable: links.length + (headOnPass ? 1 : 0),
        visMode: "fallback" as const,
        bridges,
        headT,
        missedLinks: [] as number[],
        linkAccounting: {
          expectedLinks,
          missedLinks: [] as number[],
          headBodyGap: false,
          orphanUnderParts: under.filter(Boolean).length,
          topoVisMismatch: 0,
        },
        maxSpacingDev: 0,
        expectedVisualLen: 0,
        actualVisualLen: 0,
      };
    }

    const frame = this.ensureVisualFrame();
    if (!frame) {
      const vis: { x: number; y: number }[] = [];
      return {
        logicalPath,
        cur: logicalPath,
        topo: logicalPath,
        vis,
        under: [] as boolean[],
        links: [] as number[],
        L: 0,
        drawDir: this.dir,
        headOnPass: false,
        drawable: 0,
        visMode: "fallback" as const,
        bridges,
        headT,
        missedLinks: [] as number[],
        linkAccounting: {
          expectedLinks,
          missedLinks: [] as number[],
          headBodyGap: false,
          orphanUnderParts: 0,
          topoVisMismatch: 0,
        },
        maxSpacingDev: 0,
        expectedVisualLen: 0,
        actualVisualLen: 0,
      };
    }

    const vis = this.visForPass(frame, pass);
    const cur = frame.path;
    const L = frame.logicalLen;
    const headUnder = this.headPassesUnder(frame);
    const under = frame.vis.map((_, i) => {
      if (i === 0) return headUnder;
      return frame.links[i - 1]!.under;
    });
    const drawing = pass === "under";
    const links: number[] = [];
    const missedLinks: number[] = [];
    for (const link of frame.links) {
      if (link.polyline.length < 2) {
        missedLinks.push(link.i);
        continue;
      }
      const onPass = link.legs.some((leg) => leg.under === drawing);
      if (onPass) links.push(link.i);
    }
    const headOnPass = L >= 1 && (pass === "under" ? headUnder : !headUnder);
    const drawable = links.length + (headOnPass ? 1 : 0);
    const headBodyGap =
      headOnPass && L > 1 && !links.includes(1) && !frame.links.some((l) => l.i === 1 && l.under);
    return {
      logicalPath,
      cur,
      topo: cur,
      vis,
      under,
      links,
      L,
      drawDir: frame.dir,
      headOnPass,
      drawable,
      visMode: this.sliding ? ("slide" as const) : ("idle" as const),
      bridges,
      headT,
      missedLinks,
      linkAccounting: {
        expectedLinks,
        missedLinks,
        headBodyGap,
        orphanUnderParts: under.filter(Boolean).length,
        topoVisMismatch: 0,
      },
      maxSpacingDev: frame.maxSpacingDev,
      maxArcLinkDev: frame.maxArcLinkDev,
      maxPolylineStretchDev: frame.maxPolylineStretchDev,
      maxChordSpacingDev: frame.maxChordSpacingDev,
      maxFruitArcDev: frame.maxFruitArcDev,
      offRoadVerts: frame.offRoadVerts,
      expectedVisualLen: frame.expectedBodyLen,
      actualVisualLen: frame.measuredBodyLen,
    };
  }

  /** Test harness: apply slide steps for current acc before reading draw plan. */
  prepareSlideVisualForTest() {
    if (this.sliding && this.slideStart && !this.travelRoute.length) {
      this.travelRoute = this.pathCellsToRouteTailHead(this.path(this.slideStart));
    }
    if (this.sliding) this.syncSlideToAnimation();
  }

  private drawTrainFallbackLogical(pass: "under" | "over") {
    const { ctx, cs } = this;
    const cur = this.path(this.s);
    const vis = cur.map((c) => this.center(c));
    if (!vis.length) return;
    this.headPos = vis[0]!;
    const under = cur.map((_, i) => this.isUnder(cur, i, vis));
    const drawing = pass === "under";
    const width = cs * FRUIT_RADIUS * 2;
    for (let i = 1; i < cur.length; i++) {
      if ((under[i - 1] || under[i]) !== drawing) continue;
      const a = cur[i - 1]!;
      const b = cur[i]!;
      if (this.cellStepDir(a, b) === null) continue;
      ctx.strokeStyle = "#6a3ac0";
      ctx.lineWidth = width;
      this.strokeTrackSegment(ctx, vis, a, b, i, width);
    }
    if (under[0] === drawing) {
      ctx.fillStyle = "#9b5cf5";
      ctx.beginPath();
      ctx.arc(vis[0]!.x, vis[0]!.y, cs * FRUIT_RADIUS, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  /** Draws the parts of the train that are under a bridge (pass "under") or everything else (pass "over"). */
  private drawTrain(pass: "under" | "over") {
    const { ctx, cs } = this;
    this.renderFlags = readRenderDebugFlags();
    if (this.renderFlags.rawGeometry) {
      this.drawTrainFallbackLogical(pass);
      return;
    }
    const frame = this.ensureVisualFrame();
    const plan = this.planTrainDraw(pass, this.renderFlags);
    const { cur, vis, under, links, L, drawDir } = plan;
    if (L < 1) return;
    this.headPos = vis[0]!;
    const crashing = this.phase === "crashing" || this.phase === "crashed";
    const drawing = pass === "under";

    const bodyWidth = cs * FRUIT_RADIUS * 2;
    if (pass === "over" && this.sliding) {
      this.logRenderDebug(frame, L, vis.length, links.length, under);
    }
    this.lastDrawPlan = { pass, plan };
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const runs = frame ? this.bodyStrokeRuns(frame, cur, links, drawing, bodyWidth) : [];
    const strokeRuns = (lineWidth: number, offsetY = 0) => {
      for (const run of runs) {
        this.strokeRoutePolyline(ctx, this.polylineForPass(run.pts, pass), lineWidth, offsetY);
      }
    };

    ctx.strokeStyle = "#2a1260";
    strokeRuns(bodyWidth + cs * 0.08);
    ctx.strokeStyle = "rgb(150, 88, 236)";
    strokeRuns(bodyWidth);
    ctx.strokeStyle = "rgba(255,255,255,0.28)";
    strokeRuns(bodyWidth * 0.3, -bodyWidth * 0.14);
    ctx.fillStyle = "rgba(42,18,96,0.35)";
    if (frame) {
      for (const link of frame.links) {
        if (!links.includes(link.i)) continue;
        for (const leg of link.legs) {
          if (leg.under !== drawing) continue;
          const poly = this.polylineForPass(leg.pts, pass);
          const { x: mx, y: my } = this.polylineMidpoint(poly);
          const r = bodyWidth * 0.26;
          ctx.beginPath();
          ctx.moveTo(mx, my - r);
          ctx.lineTo(mx + r, my);
          ctx.lineTo(mx, my + r);
          ctx.lineTo(mx - r, my);
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    if (L > 1 && under[L - 1] === drawing && frame) {
      const tailLink = frame.links[L - 2];
      const tailLeg = tailLink?.legs.filter((leg) => leg.under === drawing).at(-1);
      const tailRun = runs.find((run) => run.tail);
      const routeTail = tailRun?.pts ?? tailLeg?.pts ?? [vis[L - 2]!, vis[L - 1]!];
      const drawTail = this.polylineForPass(routeTail, pass);
      const b = drawTail[drawTail.length - 1]!;
      const a = drawTail.length >= 2 ? drawTail[drawTail.length - 2]! : vis[L - 2]!;
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const tailCell = cur[L - 1]!;
      const away = this.cellStepDir(cur[L - 2]!, tailCell);
      const tailSpill =
        away !== null && !this.hasFloorNeighbor(tailCell, away) ? 0 : cs * 0.16;
      const tx = b.x + ((b.x - a.x) / len) * tailSpill;
      const ty = b.y + ((b.y - a.y) / len) * tailSpill;
      ctx.strokeStyle = "#2a1260";
      ctx.lineWidth = cs * 0.1;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.strokeStyle = "#6a3ac0";
      ctx.lineWidth = cs * 0.05;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(tx, ty);
      ctx.stroke();
    }

    for (let i = L - 1; i >= 1; i--) {
      if (under[i] !== drawing) continue;
      const k = frame ? (frame.carByPart[i] ?? -1) : i - 1 < this.s.cars.length ? this.s.cars[i - 1]! : -1;
      if (k < 0) continue;
      const pulse = this.carPulse[i - 1] ?? 0;
      const ps = pulse > 0 ? 1 + 0.28 * Math.sin((1 - pulse / 0.4) * Math.PI) : 1;
      const fp = frame?.fruitPos[i - 1] ?? {
        x: (vis[i - 1]!.x + vis[i]!.x) / 2,
        y: (vis[i - 1]!.y + vis[i]!.y) / 2,
      };
      // Project the fruit at its own route position, not at the following body joint.
      // Use the same bridge projection as the body stroke.
      const fruitCell = this.cellAt(fp.x, fp.y);
      const arc = pass === "over" && fruitCell >= 0
        ? this.bridgeArcDy(fruitCell, 0.5)
        : 0;
      this.fruitBall(fp.x, fp.y + arc, cs * FRUIT_RADIUS * ps, k, true);
    }

    if (under[0] !== drawing) return;
    const hv = vis[0];
    const face = this.headDrawDir(cur, drawDir);
    const fx = DX[face];
    const fy = DY[face];
    const px = -fy;
    const py = fx;

    // A forked tongue flicks out in front of the head while the snake is alive.
    if (!crashing) {
      const flick = (Math.sin(this.t * 9) + 1) / 2;
      const tl = cs * (0.12 + 0.2 * flick);
      const bx = hv.x + fx * cs * 0.5;
      const by = hv.y + fy * cs * 0.5;
      ctx.strokeStyle = "#ff3d6e";
      ctx.lineWidth = Math.max(1.5, cs * 0.05);
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(bx + fx * tl, by + fy * tl);
      ctx.moveTo(bx + fx * tl, by + fy * tl);
      ctx.lineTo(bx + fx * (tl + cs * 0.08) + px * cs * 0.07, by + fy * (tl + cs * 0.08) + py * cs * 0.07);
      ctx.moveTo(bx + fx * tl, by + fy * tl);
      ctx.lineTo(bx + fx * (tl + cs * 0.08) - px * cs * 0.07, by + fy * (tl + cs * 0.08) - py * cs * 0.07);
      ctx.stroke();
    }

    // The head is an oval pointing the way the snake is heading, wider at the back and narrower at the snout.
    ctx.save();
    ctx.translate(hv.x, hv.y);
    ctx.rotate(Math.atan2(fy, fx));
    let along = 1;
    let across = (cs * FRUIT_RADIUS * 2) / (cs * 0.96);
    if (this.impactSquash > 0) {
      const u = this.impactSquash / IMPACT_SQUASH;
      along = 1 - 0.26 * u;
      across *= 1 + 0.22 * u;
    }
    ctx.scale(along, across);
    const headPath = (grow: number) => {
      ctx.beginPath();
      ctx.moveTo(cs * (0.52 + grow), 0);
      ctx.bezierCurveTo(cs * (0.52 + grow), -cs * (0.3 + grow), cs * (0.2 + grow), -cs * (0.5 + grow), -cs * (0.12 + grow), -cs * (0.48 + grow));
      ctx.bezierCurveTo(-cs * (0.5 + grow), -cs * (0.44 + grow), -cs * (0.5 + grow), cs * (0.44 + grow), -cs * (0.12 + grow), cs * (0.48 + grow));
      ctx.bezierCurveTo(cs * (0.2 + grow), cs * (0.5 + grow), cs * (0.52 + grow), cs * (0.3 + grow), cs * (0.52 + grow), 0);
      ctx.closePath();
    };
    ctx.fillStyle = "#ffffff";
    headPath(0.07);
    ctx.fill();
    ctx.fillStyle = "#2a1260";
    headPath(0.03);
    ctx.fill();
    ctx.fillStyle = crashing ? "#ff8fa0" : "#9b5cf5";
    headPath(0);
    ctx.fill();
    // highlight on the top of the head, and a pale snout
    ctx.fillStyle = "rgba(255,255,255,0.22)";
    ctx.beginPath();
    ctx.ellipse(cs * 0.02, -cs * 0.2, cs * 0.28, cs * 0.1, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = crashing ? "#ffd0d8" : "#c7a4ff";
    ctx.beginPath();
    ctx.ellipse(cs * 0.34, 0, cs * 0.16, cs * 0.14, 0, 0, Math.PI * 2);
    ctx.fill();
    // nostrils
    ctx.fillStyle = "#2a1260";
    for (const sd of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(cs * 0.43, sd * cs * 0.06, cs * 0.025, 0, Math.PI * 2);
      ctx.fill();
    }
    // eyes
    for (const sd of [-1, 1]) {
      const ex = cs * 0.1;
      const ey = sd * cs * 0.24;
      if (crashing) {
        ctx.strokeStyle = "#3a1020";
        ctx.lineWidth = Math.max(1.5, cs * 0.05);
        ctx.beginPath();
        ctx.moveTo(ex - cs * 0.07, ey - cs * 0.07);
        ctx.lineTo(ex + cs * 0.07, ey + cs * 0.07);
        ctx.moveTo(ex + cs * 0.07, ey - cs * 0.07);
        ctx.lineTo(ex - cs * 0.07, ey + cs * 0.07);
        ctx.stroke();
      } else {
        ctx.fillStyle = "#fff";
        ctx.beginPath();
        ctx.ellipse(ex, ey, cs * 0.12, cs * 0.13, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#2a1260";
        ctx.lineWidth = Math.max(1, cs * 0.025);
        ctx.stroke();
        ctx.fillStyle = "#1d1030";
        ctx.beginPath();
        ctx.ellipse(ex + cs * 0.04, ey, cs * 0.06, cs * 0.075, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.beginPath();
        ctx.arc(ex + cs * 0.055, ey - cs * 0.025, cs * 0.02, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  /** The magnet's reach, a pulsing ring around the head, and the fruit flying into its crates. */
  private drawMagnet() {
    const { ctx, cs } = this;
    for (const f of this.flying) {
      const a = this.center(f.from);
      const b = this.center(f.to);
      const u = clamp(f.t / 0.5, 0, 1);
      const e = u * u * (3 - 2 * u);
      const x = a.x + (b.x - a.x) * e;
      const y = a.y + (b.y - a.y) * e - Math.sin(Math.PI * u) * cs * 1.1;
      this.fruitBall(x, y, cs * FRUIT_RADIUS * (1 - 0.45 * e), f.k, false);
    }
    if (this.magnetT <= 0 || this.phase === "menu") return;
    const { x, y } = this.headPos;
    const R = cs * MAGNET_RADIUS;
    const pulse = 1 + Math.sin(this.t * 6) * 0.025;
    // fades out and blinks over the last second, so the player sees it is about to end
    const fade = this.magnetT < 1 ? 0.45 + 0.55 * Math.abs(Math.sin(this.t * 14)) : 1;
    ctx.save();
    ctx.globalAlpha = fade;
    const g = ctx.createRadialGradient(x, y, R * 0.2, x, y, R * pulse);
    g.addColorStop(0, "rgba(255,90,90,0)");
    g.addColorStop(0.85, "rgba(255,90,140,0.14)");
    g.addColorStop(1, "rgba(255,90,140,0.32)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, R * pulse, 0, Math.PI * 2);
    ctx.fill();
    ctx.setLineDash([cs * 0.35, cs * 0.25]);
    ctx.lineDashOffset = -this.t * cs * 1.2;
    ctx.lineWidth = Math.max(2, cs * 0.07);
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.beginPath();
    ctx.arc(x, y, R * pulse, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = `${Math.round(cs * 0.55)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("🧲", x, y - cs * 0.78);
    ctx.restore();
  }

  private recordRenderDiagnostics() {
    if (this.renderDiag.isPaused) return;
    this.renderFlags = readRenderDebugFlags();
    const over = this.planTrainDraw("over", this.renderFlags);
    const under = this.planTrainDraw("under", this.renderFlags);
    const clipPath = this.trainClipPath();
    const accounted = new Set([...over.links, ...under.links.map((i) => i)]);
    let unaccounted = 0;
    for (let i = 1; i < over.L; i++) {
      if (over.missedLinks.includes(i)) continue;
      if (!accounted.has(i)) unaccounted++;
    }
    const snapshot: TrainDrawPlanSnapshot = {
      frame: this.renderFrame,
      level: this.n,
      phase: this.phase,
      sliding: this.sliding,
      settling: this.settleT > 0,
      headCell: this.s.head,
      headXY: { x: this.headPos.x, y: this.headPos.y },
      logicalPath: [...over.logicalPath],
      prevPath: [...this.prevPath],
      logicalLen: over.logicalPath.length,
      visLen: over.vis.length,
      pathForDraw: [...over.cur],
      movementDir: this.dir,
      headSlideT: over.headT,
      acc: this.acc,
      moveDur: this.moveDur,
      segmentsBeforeClip: over.L,
      deadEndClipEnds: this.deadEndClipCount(clipPath),
      underCount: over.under.filter(Boolean).length,
      overLinkCount: over.links.length,
      underLinkCount: under.links.length,
      headOnOver: over.headOnPass,
      headOnUnder: under.headOnPass,
      drawableTotal: over.drawable + under.drawable,
      slidingVisMode: over.visMode,
      activeBridgeCells: over.bridges,
      lastSteer: this.lastSteer,
      flags: { ...this.renderFlags },
      expectedLinks: Math.max(0, over.L - 1),
      missedLinks: [...over.missedLinks],
      headBodyGap:
        over.headOnPass &&
        over.L > 1 &&
        !over.links.includes(1) &&
        !under.links.includes(1),
      topoVisMismatch: over.linkAccounting.topoVisMismatch,
      unaccountedLinks: unaccounted,
      maxSpacingDev: over.maxSpacingDev,
      maxArcLinkDev: over.maxArcLinkDev,
      maxChordSpacingDev: over.maxChordSpacingDev,
      maxFruitArcDev: over.maxFruitArcDev,
      offRoadVerts: over.offRoadVerts,
      expectedVisualLen: over.expectedVisualLen,
      actualVisualLen: over.actualVisualLen,
    };
    this.renderDiag.ring(snapshot);
    const fail = this.renderDiag.detectAndCapture(snapshot, this.renderFlags);
    if (fail && this.renderFlags.logPipeline) {
      console.warn("[snacky render failure]", fail.reason, snapshot);
    }
  }

  /** Export rolling diagnostics / failure JSON (developer). */
  exportRenderDiagnostics() {
    return this.renderDiag.exportJson();
  }

  clearRenderDiagnostics() {
    this.renderDiag.clearFailure();
  }

  /** Deterministic draw plan for render regression tests (no canvas). */
  planTrainDrawForTest(pass: "under" | "over", flags?: Partial<RenderDebugFlags>) {
    this.prepareSlideVisualForTest();
    const f = { ...readRenderDebugFlags(), ...flags };
    return this.planTrainDraw(pass, f);
  }

  private render() {
    if (this.renderDiag.isPaused) return;
    if (this.phase === "playing" && this.sliding) this.syncSlideToAnimation();
    const { ctx, W, H, cs } = this;
    this.renderFrame++;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.save();
    if (this.shake > 0) {
      const m = this.shake * 12;
      ctx.translate(rand(-m, m), rand(-m, m));
    }
    if (this.impactSquash > 0) {
      const u = this.impactSquash / IMPACT_SQUASH;
      const nudge = cs * 0.07 * u * (this.dir === 2 ? 1 : this.dir === 0 ? -1 : 0.35);
      ctx.translate(0, nudge);
    }

    // Layer 0 — background track (snake draws later, above these)
    this.drawGrass();
    this.drawRoads();
    this.drawDots();
    this.drawGates();
    this.drawBoards();

    const { cols, rows, fruitIdx } = this.L;
    for (let c = 0; c < cols * rows; c++) {
      const fi = fruitIdx[c];
      if (fi < 0 || !(this.s.mask & (1 << fi))) continue;
      const pop = this.fruitPopScale(fi);
      if (pop < 0.05) continue;
      const p = this.center(c);
      const bob = Math.sin(this.t * 4 + c) * cs * 0.03;
      this.fruitBall(p.x, p.y + bob, cs * FRUIT_RADIUS * pop, this.L.fruitColor[fi], true);
    }
    // One crate per station, showing the color it is on now. A finished station is left as bare grass.
    for (let i = 0; i < this.L.stationCell.length; i++) {
      const k = activeColor(this.L, this.s, i);
      const a = this.appear[i] ?? 9;
      if (k < 0 || a < 0) continue;
      const pop = a >= 0.35 ? 1 : 1 + Math.sin((a / 0.35) * Math.PI) * 0.18; // little bounce when it appears
      // Crates waiting under this one in the station's queue show as slabs peeking out below it.
      const up = this.upcomingColors(i);
      const stacked = a >= 0.35 && up.length > 0;
      if (stacked) this.drawCrateStack(this.L.stationCell[i], up);
      this.drawCrate(this.L.stationCell[i], k, this.got(i), a >= 0.35 ? 1 : (a / 0.35) * pop, 1, !stacked);
    }
    for (const c of this.leaving) {
      const u = c.t / 0.7;
      this.drawCrate(c.cell, c.k, c.count, 1 + u * 0.25 - u * u * 0.9, 1 - u);
    }

    this.renderFlags = readRenderDebugFlags();
    const noBridge = this.renderFlags.noBridgeClip;

    // Never mask the entire train to trim a head/tail cap. A dead-end
    // rectangle can overlap other valid road cells and erase internal links.
    // The continuous body renderer already handles exposed endpoint caps.
    const drawUnder = () => {
      this.ctx.save();
      this.drawTrain("under");
      this.ctx.restore();
    };
    // Parts of the train under a bridge are drawn first, then the deck covers them, then everything else.
    if (noBridge) drawUnder();
    else this.clipUnderBridges(drawUnder);
    this.drawBridgeDecks();
    this.ctx.save();
    this.drawTrain("over");
    this.ctx.restore();
    this.recordRenderDiagnostics();
    this.drawMagnet();
    for (const f of this.quickUnload) {
      const u = clamp(f.elapsed / 0.24, 0, 1);
      const e = this.easeOut(u);
      ctx.save();
      ctx.globalAlpha = 1 - u * u;
      this.fruitBall(f.x + (f.tx - f.x) * e, f.y + (f.ty - f.y) * e - Math.sin(Math.PI * u) * cs * 0.35, cs * FRUIT_RADIUS * (1 - 0.65 * u), f.color, false);
      ctx.restore();
    }

    for (const p of this.particles) {
      const a = 1 - p.life / p.max;
      if (p.text) {
        ctx.save();
        ctx.globalAlpha = a;
        ctx.font = `900 ${cs * 0.5}px ${FONT}`;
        ctx.textAlign = "center";
        ctx.lineWidth = 4;
        ctx.strokeStyle = "rgba(20,20,40,0.7)";
        ctx.strokeText(p.text, p.x, p.y);
        ctx.fillStyle = "#fff";
        ctx.fillText(p.text, p.x, p.y);
        ctx.restore();
      } else {
        ctx.globalAlpha = a;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * a + 1, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
    if (this.phase !== "menu") this.drawHud();
    void W;
    void H;
  }

  private drawHud() {
    const { ctx, W, H } = this;
    const n = this.n;
    const bannerW = Math.min(W * 0.5, 200);
    const bx = W / 2 - bannerW / 2;
    const by = 14 + this.safeTop;

    ctx.save();
    ctx.fillStyle = "#c9a13a";
    ctx.beginPath();
    ctx.roundRect(bx, by, bannerW, 30, 8);
    ctx.fill();
    ctx.fillStyle = "#ffe27a";
    ctx.beginPath();
    ctx.roundRect(bx + 3, by + 3, bannerW - 6, 24, 6);
    ctx.fill();
    ctx.fillStyle = "#a6571c";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${clamp(W * 0.04, 13, 18)}px ${FONT}`;
    ctx.fillText(`Level ${n}`, W / 2, by + 15);
    const badge = levelBadge(n);
    if (badge) {
      ctx.font = `900 ${clamp(W * 0.028, 9, 12)}px ${FONT}`;
      ctx.fillStyle = n >= 30 ? "#ff5d5d" : "#e85d2b";
      ctx.fillText(badge, W / 2, by + 28);
    }

    const barY = by + 42;
    const barX = W * 0.14;
    const barW = W * 0.72;
    ctx.fillStyle = "#6b4a1a";
    ctx.beginPath();
    ctx.roundRect(barX, barY, barW, 12, 6);
    ctx.fill();
    const prog = this.total ? this.gotTotal() / this.total : 0;
    if (prog > 0) {
      ctx.fillStyle = "#ffb020";
      ctx.beginPath();
      ctx.roundRect(barX, barY, Math.max(12, barW * prog), 12, 6);
      ctx.fill();
    }
    ctx.fillStyle = "#8e4fe8";
    ctx.beginPath();
    ctx.roundRect(barX - 22, barY - 8, 26, 28, 8);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(barX - 13, barY + 4, 3, 0, Math.PI * 2);
    ctx.arc(barX - 5, barY + 4, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffd23a";
    ctx.font = `900 ${clamp(W * 0.06, 20, 28)}px ${FONT}`;
    ctx.fillText("★", barX + barW + 16, barY + 6);

    ctx.textAlign = "left";
    ctx.fillStyle = "#fff";
    ctx.font = `800 ${clamp(W * 0.035, 12, 16)}px ${FONT}`;
    ctx.fillText(`🧺 ${this.delivered} delivered`, 14, H - 22);
    ctx.textAlign = "right";
    ctx.fillText(`🍎 ${this.remaining()} left`, W - 14, H - 22);
    ctx.restore();

    if (this.phase === "playing" && this.banner > 0) {
      ctx.save();
      ctx.globalAlpha = clamp(this.banner / 0.6, 0, 1);
      ctx.textAlign = "center";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "rgba(20,20,40,0.7)";
      ctx.fillStyle = "#fff";
      ctx.lineWidth = 8;
      ctx.font = `900 ${clamp(W * 0.1, 30, 52)}px ${FONT}`;
      ctx.strokeText(`Level ${n}`, W / 2, H * 0.5);
      ctx.fillText(`Level ${n}`, W / 2, H * 0.5);
      const badge = levelBadge(n);
      if (badge) {
        ctx.font = `900 ${clamp(W * 0.065, 18, 28)}px ${FONT}`;
        ctx.fillStyle = "#ffd54a";
        ctx.strokeStyle = "#a63a20";
        ctx.lineWidth = 4;
        ctx.strokeText(badge, W / 2, H * 0.5 + 44);
        ctx.fillText(badge, W / 2, H * 0.5 + 44);
      }
      ctx.lineWidth = 5;
      ctx.font = `700 ${clamp(W * 0.04, 13, 17)}px ${FONT}`;
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = "rgba(20,20,40,0.7)";
      ctx.strokeText("Match each fruit to its crate color", W / 2, H * 0.5 + (badge ? 78 : 40));
      ctx.fillText("Match each fruit to its crate color", W / 2, H * 0.5 + (badge ? 78 : 40));
      ctx.restore();
    }
  }
}
