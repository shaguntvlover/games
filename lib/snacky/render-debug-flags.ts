/** Developer toggles (localStorage). Switch without restarting the level. */
export interface RenderDebugFlags {
  noDeadEndClip: boolean;
  noBridgeClip: boolean;
  noInterp: boolean;
  rawGeometry: boolean;
  pauseOnFail: boolean;
  logPipeline: boolean;
}

const KEYS = {
  noDeadEndClip: "snackyRenderNoDeadEndClip",
  noBridgeClip: "snackyRenderNoBridgeClip",
  noInterp: "snackyRenderNoInterp",
  rawGeometry: "snackyRenderRaw",
  pauseOnFail: "snackyRenderPauseOnFail",
  logPipeline: "snackyRenderPipeline",
} as const;

export function readRenderDebugFlags(): RenderDebugFlags {
  if (typeof localStorage === "undefined") {
    return {
      noDeadEndClip: false,
      noBridgeClip: false,
      noInterp: false,
      rawGeometry: false,
      pauseOnFail: false,
      logPipeline: false,
    };
  }
  const on = (k: string) => localStorage.getItem(k) === "1";
  return {
    noDeadEndClip: on(KEYS.noDeadEndClip),
    noBridgeClip: on(KEYS.noBridgeClip),
    noInterp: on(KEYS.noInterp),
    rawGeometry: on(KEYS.rawGeometry),
    pauseOnFail: on(KEYS.pauseOnFail),
    logPipeline: on(KEYS.logPipeline),
  };
}

export function clearRenderFailureSnapshot() {
  if (typeof localStorage !== "undefined") localStorage.removeItem("snackyRenderFailureSnapshot");
}