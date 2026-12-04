import type { RenderDebugFlags } from "./render-debug-flags";

export interface TrainDrawPlanSnapshot {
  frame: number;
  level: number;
  phase: string;
  sliding: boolean;
  settling: boolean;
  headCell: number;
  headXY: { x: number; y: number };
  logicalPath: number[];
  prevPath: number[];
  logicalLen: number;
  visLen: number;
  pathForDraw: number[];
  movementDir: number;
  headSlideT: number;
  acc: number;
  moveDur: number;
  segmentsBeforeClip: number;
  deadEndClipEnds: number;
  underCount: number;
  overLinkCount: number;
  underLinkCount: number;
  headOnOver: boolean;
  headOnUnder: boolean;
  drawableTotal: number;
  slidingVisMode: "slide" | "idle" | "fallback";
  activeBridgeCells: number[];
  lastSteer: number;
  flags: RenderDebugFlags;
  expectedLinks: number;
  missedLinks: number[];
  headBodyGap: boolean;
  topoVisMismatch: number;
  unaccountedLinks: number;
  maxSpacingDev: number;
  maxArcLinkDev?: number;
  maxChordSpacingDev?: number;
  maxFruitArcDev?: number;
  offRoadVerts?: number;
  expectedVisualLen: number;
  actualVisualLen: number;
}

export interface RenderFailureRecord extends TrainDrawPlanSnapshot {
  reason: string;
  capturedAt: number;
}

const BUFFER_CAP = 300;

export class RenderDiagnostics {
  private buffer: TrainDrawPlanSnapshot[] = [];
  private failure: RenderFailureRecord | null = null;
  private paused = false;

  get isPaused() {
    return this.paused;
  }

  get lastFailure() {
    return this.failure;
  }

  ring(snapshot: TrainDrawPlanSnapshot) {
    this.buffer.push(snapshot);
    if (this.buffer.length > BUFFER_CAP) this.buffer.shift();
  }

  getBuffer() {
    return [...this.buffer];
  }

  detectAndCapture(
    snapshot: TrainDrawPlanSnapshot,
    flags: RenderDebugFlags,
  ): RenderFailureRecord | null {
    const totalFail =
      snapshot.logicalLen >= 1 && snapshot.phase === "playing" && snapshot.drawableTotal < 1;
    const partialFail =
      snapshot.logicalLen >= 1 &&
      snapshot.phase === "playing" &&
      (snapshot.headBodyGap ||
        snapshot.missedLinks.length > 0 ||
        snapshot.unaccountedLinks > 0 ||
        (snapshot.maxArcLinkDev ?? snapshot.maxSpacingDev) > 0.18);
    if (!totalFail && !partialFail) return null;
    const reason = totalFail
      ? snapshot.sliding && snapshot.visLen < 1
        ? "empty_vis_during_slide"
        : snapshot.overLinkCount + snapshot.underLinkCount < 1 &&
            !snapshot.headOnOver &&
            !snapshot.headOnUnder
          ? "no_links_and_no_head"
          : "zero_drawable_geometry"
      : (snapshot.maxArcLinkDev ?? snapshot.maxSpacingDev) > 0.18
        ? "body_arc_link_stretch"
        : snapshot.headBodyGap
          ? "head_disconnected_from_body"
          : snapshot.unaccountedLinks > 0
            ? "unaccounted_body_links"
            : "missed_link_topology";
    if (!this.failure) {
      this.failure = { ...snapshot, reason, capturedAt: Date.now() };
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(
            "snackyRenderFailureSnapshot",
            JSON.stringify({
              failure: this.failure,
              buffer: this.getBuffer(),
            }),
          );
        } catch {
          /* quota */
        }
      }
      if (flags.pauseOnFail) this.paused = true;
    }
    return this.failure;
  }

  clearFailure() {
    this.failure = null;
    this.paused = false;
  }

  exportJson() {
    return JSON.stringify(
      {
        failure: this.failure,
        buffer: this.getBuffer(),
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    );
  }
}