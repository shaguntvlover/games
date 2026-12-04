/** Immutable per-frame snake visual geometry (gameplay state is read-only input). */

export type XY = { x: number; y: number };

export interface VisualLinkLeg {
  under: boolean;
  pts: XY[];
}

export interface VisualLink {
  /** Body segment index (link between part i-1 and i). */
  i: number;
  /** Authoritative stroke path along travelled route (includes corner vertices). */
  polyline: XY[];
  /** Split at bridge boundaries — each run strokes independently. */
  legs: VisualLinkLeg[];
  /** True when any leg travels under a bridge deck. */
  under: boolean;
  /** Part indices for fruit / bridge arc metadata. */
  partA: number;
  partB: number;
}

export interface VisualTrainFrame {
  logicalLen: number;
  pitch: number;
  /** Sum of arc lengths along each link polyline (authoritative body length). */
  measuredBodyLen: number;
  /** Max |linkArcLen - pitch| / pitch across body links. */
  maxArcLinkDev: number;
  /** Polyline edge length exceeding arc span (often corner dense paths; diagnostic). */
  maxPolylineStretchDev: number;
  /** Chord distance between adjacent part samples (diagnostic; high on corners). */
  maxChordSpacingDev: number;
  /** Max fruit anchor deviation from arc-length sampling / pitch. */
  maxFruitArcDev: number;
  /** Route vertices not on a road cell (should be 0). */
  offRoadVerts: number;
  /** (logicalLen - 1) * pitch */
  expectedBodyLen: number;
  /** Total arc-length of travelled route polyline. */
  routeArcLen: number;
  /** Alias for maxArcLinkDev (draw-plan compatibility). */
  maxSpacingDev: number;
  spacings: number[];
  vis: XY[];
  /** Gameplay cell nearest each sample (rules / fruit colors only). */
  path: number[];
  te: number[];
  carByPart: number[];
  dir: number;
  links: VisualLink[];
  /** Fruit anchor positions (arc-length on route). */
  fruitPos: XY[];
  headArc: number;
  routePts: XY[];
  routeCum: number[];
}

export function polylineLength(pts: XY[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  }
  return len;
}

export function polylineCumulative(pts: XY[]): number[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i]!.x - pts[i - 1]!.x;
    const dy = pts[i]!.y - pts[i - 1]!.y;
    cum.push(cum[i - 1]! + Math.hypot(dx, dy));
  }
  return cum;
}

export function sampleArc(pts: XY[], cum: number[], dist: number): XY {
  if (!pts.length) return { x: 0, y: 0 };
  if (dist <= 0) return { x: pts[0]!.x, y: pts[0]!.y };
  const end = cum[cum.length - 1]!;
  if (dist >= end) return { x: pts[pts.length - 1]!.x, y: pts[pts.length - 1]!.y };
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid]! <= dist) lo = mid;
    else hi = mid;
  }
  const seg = cum[hi]! - cum[lo]!;
  const u = seg > 1e-6 ? (dist - cum[lo]!) / seg : 0;
  const a = pts[lo]!;
  const b = pts[hi]!;
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

/** Extract polyline along route between arc distances d0 < d1 (includes interior vertices). */
export function extractArcSegment(pts: XY[], cum: number[], d0: number, d1: number): XY[] {
  if (!pts.length) return [];
  const lo = Math.min(d0, d1);
  const hi = Math.max(d0, d1);
  const out: XY[] = [sampleArc(pts, cum, lo)];
  for (let v = 1; v < pts.length - 1; v++) {
    const cd = cum[v]!;
    if (cd > lo + 1e-4 && cd < hi - 1e-4) out.push({ x: pts[v]!.x, y: pts[v]!.y });
  }
  const end = sampleArc(pts, cum, hi);
  const last = out[out.length - 1]!;
  if (Math.hypot(end.x - last.x, end.y - last.y) > 0.3) out.push(end);
  return out.length >= 2 ? out : [out[0]!, end];
}

/** Split at polyline vertices where adjacent edge under/over classification changes. */
export function splitPolylineByFlag<T extends XY>(
  poly: T[],
  isUnderLeg: (legIndex: number) => boolean,
): { under: boolean; pts: T[] }[] {
  if (poly.length < 2) return [{ under: isUnderLeg(0), pts: [...poly] }];
  const runs: { under: boolean; pts: T[] }[] = [];
  let runUnder = isUnderLeg(0);
  let seg: T[] = [poly[0]!];
  for (let leg = 0; leg < poly.length - 1; leg++) {
    seg.push(poly[leg + 1]!);
    const atEnd = leg === poly.length - 2;
    const nextUnder = atEnd ? runUnder : isUnderLeg(leg + 1);
    if (atEnd || nextUnder !== runUnder) {
      runs.push({ under: runUnder, pts: seg });
      if (!atEnd) {
        runUnder = nextUnder;
        seg = [poly[leg + 1]!];
      }
    }
  }
  return runs.length ? runs : [{ under: isUnderLeg(0), pts: [...poly] }];
}