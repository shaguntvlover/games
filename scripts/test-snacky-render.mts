/**
 * Rendering regression: ensures draw plans never drop all geometry while the train exists.
 * Run: npx tsx scripts/test-snacky-render.mts
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  parseLevel,
  initialState,
  slideWithTrace,
  copyState,
  type LevelData,
} from "../lib/snacky/level.ts";

const complex = JSON.parse(
  readFileSync(new URL("../lib/snacky/levels-complex.json", import.meta.url), "utf8"),
) as LevelData[];

type EngineMod = typeof import("../lib/snacky/engine.ts");

function mockCanvas() {
  const noop = () => {};
  const ctx = {
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    rotate: noop,
    setTransform: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    rect: noop,
    roundRect: noop,
    fillRect: noop,
    fillText: noop,
    strokeText: noop,
    setLineDash: noop,
    createRadialGradient: () => ({ addColorStop: noop }),
    createLinearGradient: () => ({ addColorStop: noop }),
    measureText: () => ({ width: 10 }),
    canvas: { width: 400, height: 700 },
  } as unknown as CanvasRenderingContext2D;
  return {
    width: 400,
    height: 700,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
}

async function loadEngine(): Promise<EngineMod> {
  return import("../lib/snacky/engine.ts");
}

interface Sample {
  level: number;
  label: string;
  u: number;
  sliding: boolean;
}

function collectFailures(
  engine: InstanceType<EngineMod["SnackyEngine"]>,
  sample: Sample,
): string | null {
  const over = engine.planTrainDrawForTest("over");
  const under = engine.planTrainDrawForTest("under");
  const logicalLen = over.logicalPath.length;
  if (logicalLen < 1) return null;
  const drawable = over.drawable + under.drawable;
  if (drawable < 1) {
    return `L${sample.level} ${sample.label} u=${sample.u.toFixed(3)} sliding=${sample.sliding} logical=${logicalLen} overLinks=${over.links.length} underLinks=${under.links.length} headOver=${over.headOnPass} headUnder=${under.headOnPass} visMode=${over.visMode}`;
  }
  if (over.headOnPass && over.L > 1 && !over.links.includes(1) && !under.links.includes(1)) {
    return `L${sample.level} ${sample.label} headBodyGap`;
  }
  if ((over as { maxSpacingDev?: number }).maxSpacingDev! > 0.35) {
    return `L${sample.level} ${sample.label} stretch dev=${(over as { maxSpacingDev?: number }).maxSpacingDev!.toFixed(3)}`;
  }
  const accounted = new Set([...over.links, ...under.links]);
  for (let i = 1; i < over.L; i++) {
    if (over.missedLinks.includes(i)) continue;
    if (!accounted.has(i)) {
      return `L${sample.level} ${sample.label} unaccounted link ${i}`;
    }
  }
  return null;
}

async function main() {
  const { SnackyEngine, useMaze } = await loadEngine();
  useMaze("complex");
  let failures = 0;
  let samples = 0;

  for (let li = 1; li <= complex.length; li++) {
    const L = parseLevel(complex[li - 1]!);
    let s = initialState(L);
    const canvas = mockCanvas();
    const engine = new SnackyEngine(canvas, () => {});
    (engine as unknown as { build: (n: number) => void }).build(li);

    for (const d of [0, 1, 2, 3]) {
      const trace = slideWithTrace(L, s, d);
      if (!trace.ok || !trace.steps.length) {
        s = copyState(trace.ok ? trace.final : s);
        continue;
      }
      (engine as unknown as { s: typeof s }).s = copyState(s);
      (engine as unknown as { slideStart: typeof s }).slideStart = copyState(s);
      (engine as unknown as { slideSteps: typeof trace.steps }).slideSteps = trace.steps.map((r) => ({
        ...r,
        state: copyState(r.state),
      }));
      (engine as unknown as { slideDirs: number[] }).slideDirs = trace.dirs;
      (engine as unknown as { slideCells: number[] }).slideCells = [s.head, ...trace.steps.map((x) => x.state.head)];
      (engine as unknown as { sliding: boolean }).sliding = true;
      (engine as unknown as { slideApplied: number }).slideApplied = 0;
      const slideBegin = copyState(s);
      const n = trace.steps.length;
      const segs = Math.max(1, (engine as unknown as { slideCells: number[] }).slideCells.length - 1);
      const moveDur = 0.5 * segs;
      (engine as unknown as { moveDur: number }).moveDur = moveDur;

      for (const frac of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
        (engine as unknown as { acc: number }).acc = moveDur * frac;
        const u = frac * n;
        const stepIdx = Math.floor(u);
        (engine as unknown as { s: typeof s }).s =
          frac <= 0 ? copyState(slideBegin) : copyState(trace.steps[Math.min(stepIdx, n - 1)]!.state);
        (engine as unknown as { slideApplied: number }).slideApplied = stepIdx;
        samples++;
        const err = collectFailures(engine, {
          level: li,
          label: `dir${d}@${frac.toFixed(2)}`,
          u,
          sliding: true,
        });
        if (err) {
          failures++;
          console.log("FAIL", err);
        }
      }

      (engine as unknown as { sliding: boolean }).sliding = false;
      (engine as unknown as { s: typeof s }).s = copyState(trace.final);
      (engine as unknown as { prevPath: number[] }).prevPath = [s.head, ...trace.steps.map((x) => x.state.head)].slice(
        0,
        (engine as unknown as { path: (st: typeof s) => number[] }).path(trace.final).length,
      );
      samples++;
      const idleErr = collectFailures(engine, {
        level: li,
        label: `dir${d}@rest`,
        u: n,
        sliding: false,
      });
      if (idleErr) {
        failures++;
        console.log("FAIL", idleErr);
      }
      s = copyState(trace.final);
    }
  }

  // Level 2 cell 68 / 69 junction probes from replay positions
  const L2 = parseLevel(complex[1]!);
  const junctionEngine = new SnackyEngine(mockCanvas(), () => {});
  (junctionEngine as unknown as { build: (n: number) => void }).build(2);
  for (const head of [68, 69]) {
    const st = copyState(initialState(L2));
    st.head = head;
    (junctionEngine as unknown as { s: typeof st }).s = st;
    (junctionEngine as unknown as { prevPath: number[] }).prevPath = [...[st.head, ...st.body]];
    (junctionEngine as unknown as { sliding: boolean }).sliding = false;
    samples++;
    const err = collectFailures(junctionEngine, { level: 2, label: `junction@${head}`, u: 0, sliding: false });
    if (err) {
      failures++;
      console.log("FAIL", err);
    }
  }

  console.log(`render regression: ${failures} failures / ${samples} samples`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});