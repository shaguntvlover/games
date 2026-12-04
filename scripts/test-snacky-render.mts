/**
 * Rendering regression: draw plans + arc-length body metrics (not chord false-positives).
 * Run: npx tsx scripts/test-snacky-render.mts
 */
import { readFileSync } from "node:fs";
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

type Plan = ReturnType<InstanceType<EngineMod["SnackyEngine"]>["planTrainDrawForTest"]>;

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

const ARC_FAIL = 0.12;
const OFFROAD_FAIL = 1;

function collectFailures(
  over: Plan,
  under: Plan,
  sample: Sample,
): { real: string | null; chordNote: string | null; stretchNote: string | null } {
  const logicalLen = over.logicalPath.length;
  if (logicalLen < 1) return { real: null, chordNote: null, stretchNote: null };
  const drawable = over.drawable + under.drawable;
  if (drawable < 1) {
    return {
      real: `L${sample.level} ${sample.label} zero_drawable logical=${logicalLen} overLinks=${over.links.length} underLinks=${under.links.length}`,
      chordNote: null,
      stretchNote: null,
    };
  }
  if (over.headOnPass && over.L > 1 && !over.links.includes(1) && !under.links.includes(1)) {
    return { real: `L${sample.level} ${sample.label} headBodyGap`, chordNote: null, stretchNote: null };
  }
  const arcDev = (over as { maxArcLinkDev?: number }).maxArcLinkDev ?? over.maxSpacingDev;
  if (arcDev > ARC_FAIL) {
    return {
      real: `L${sample.level} ${sample.label} arcLinkDev=${arcDev.toFixed(3)} offRoad=${(over as { offRoadVerts?: number }).offRoadVerts ?? 0}`,
      chordNote: null,
      stretchNote: null,
    };
  }
  const offRoad = (over as { offRoadVerts?: number }).offRoadVerts ?? 0;
  if (offRoad >= OFFROAD_FAIL) {
    return { real: `L${sample.level} ${sample.label} offRoadVerts=${offRoad}`, chordNote: null, stretchNote: null };
  }
  const stretch = (over as { maxPolylineStretchDev?: number }).maxPolylineStretchDev;
  let stretchNote: string | null = null;
  if (stretch !== undefined && stretch > 0.35) {
    stretchNote = `L${sample.level} ${sample.label} polyStretch=${stretch.toFixed(3)}`;
  }
  const chord = (over as { maxChordSpacingDev?: number }).maxChordSpacingDev;
  let chordNote: string | null = null;
  if (chord !== undefined && chord > 0.35) {
    chordNote = `L${sample.level} ${sample.label} chordOnly=${chord.toFixed(3)} (expected on corners)`;
  }
  const accounted = new Set([...over.links, ...under.links]);
  for (let i = 1; i < over.L; i++) {
    if (over.missedLinks.includes(i)) continue;
    if (!accounted.has(i)) {
      return { real: `L${sample.level} ${sample.label} unaccounted link ${i}`, chordNote: null, stretchNote: null };
    }
  }
  return { real: null, chordNote, stretchNote };
}

async function main() {
  const { SnackyEngine, useMaze } = await loadEngine();
  useMaze("complex");
  let realFailures = 0;
  let chordWarnings = 0;
  let stretchNotes = 0;
  let samples = 0;

  for (let li = 1; li <= complex.length; li++) {
    const L = parseLevel(complex[li - 1]!);
    let s = initialState(L);
    const canvas = mockCanvas();
    const engine = new SnackyEngine(canvas, () => {});
    (engine as unknown as { build: (n: number) => void }).build(li);
    (engine as unknown as { phase: string }).phase = "playing";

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
      (engine as unknown as { slideSeq: number }).slideSeq = ((engine as unknown as { slideSeq: number }).slideSeq ?? 0) + 1;
      const slideBegin = copyState(s);
      const n = trace.steps.length;
      const segs = Math.max(1, (engine as unknown as { slideCells: number[] }).slideCells.length - 1);
      const moveDur = 0.5 * segs;
      (engine as unknown as { moveDur: number }).moveDur = moveDur;

      for (const frac of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
        (engine as unknown as { s: typeof s }).s = copyState(slideBegin);
        (engine as unknown as { slideApplied: number }).slideApplied = 0;
        (engine as unknown as { travelRoute: { x: number; y: number }[] }).travelRoute = [];
        (engine as unknown as { acc: number }).acc = moveDur * frac;
        const u = frac * n;
        engine.prepareSlideVisualForTest();
        // Route length must equal the starting body plus the actual head
        // distance, never the replayed history of already-applied steps.
        const internals = engine as unknown as {
          cs: number;
          headSlideT: () => number;
          path: (st: typeof s) => number[];
          buildRoutePolyline: () => { headArc: number };
          slideApplied: number;
        };
        const travelled = internals.headSlideT() * n;
        const expectedRoute = (internals.path(slideBegin).length - 1 + travelled) * internals.cs;
        const actualRoute = internals.buildRoutePolyline().headArc;
        if (Math.abs(actualRoute - expectedRoute) > 0.01) {
          realFailures++;
          console.log("FAIL", `L${li} dir${d}@${frac} route replay: expected=${expectedRoute} actual=${actualRoute}`);
        }
        if (internals.slideApplied !== Math.min(n, Math.floor(travelled))) {
          realFailures++;
          console.log("FAIL", `L${li} dir${d}@${frac} step applied before arrival`);
        }
        samples++;
        const over = engine.planTrainDrawForTest("over");
        const under = engine.planTrainDrawForTest("under");
        const { real, chordNote, stretchNote } = collectFailures(over, under, {
          level: li,
          label: `dir${d}@${frac.toFixed(2)}`,
          u,
          sliding: true,
        });
        if (real) {
          realFailures++;
          console.log("FAIL", real);
        } else if (chordNote) {
          chordWarnings++;
          console.log("CHORD", chordNote);
        } else if (stretchNote) {
          stretchNotes++;
          console.log("STRETCH", stretchNote);
        }
      }

      (engine as unknown as { sliding: boolean }).sliding = false;
      (engine as unknown as { s: typeof s }).s = copyState(trace.final);
      (engine as unknown as { prevPath: number[] }).prevPath = [s.head, ...trace.steps.map((x) => x.state.head)].slice(
        0,
        (engine as unknown as { path: (st: typeof s) => number[] }).path(trace.final).length,
      );
      samples++;
      const over = engine.planTrainDrawForTest("over");
      const under = engine.planTrainDrawForTest("under");
      const { real, chordNote, stretchNote } = collectFailures(over, under, {
        level: li,
        label: `dir${d}@rest`,
        u: n,
        sliding: false,
      });
      if (real) {
        realFailures++;
        console.log("FAIL", real);
      } else if (chordNote) {
        chordWarnings++;
        console.log("CHORD", chordNote);
      } else if (stretchNote) {
        stretchNotes++;
        console.log("STRETCH", stretchNote);
      }
      s = copyState(trace.final);
    }
  }

  console.log(
    `render regression: ${realFailures} real failures, ${chordWarnings} chord notes, ${stretchNotes} poly stretch notes / ${samples} samples`,
  );
  process.exit(realFailures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});