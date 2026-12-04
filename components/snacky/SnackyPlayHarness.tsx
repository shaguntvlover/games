"use client";

import { useEffect, useRef } from "react";
import { SnackyEngine, useMaze } from "@/lib/snacky/engine";

/** Minimal client-only Snacky mount for Playwright / dev (skips menu shell). */
export default function SnackyPlayHarness({ level }: { level: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame) return;

    useMaze("complex");
    const engine = new SnackyEngine(canvas, () => {});
    const fit = () => {
      const r = canvas.getBoundingClientRect();
      engine.resize(r.width, r.height, Math.min(window.devicePixelRatio || 1, 3));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(canvas);
    engine.start(level);
    engine.mount();
    document.body.dataset.snackyEngineReady = "1";

    const w = window as unknown as {
      snackyPlanTrainDrawForTest?: (pass: "over" | "under") => unknown;
      snackySteer?: (d: number) => void;
      __snackyEngine?: SnackyEngine;
    };
    w.snackyPlanTrainDrawForTest = (pass) => engine.planTrainDrawForTest(pass);
    w.snackySteer = (d) => engine.steer(d);
    w.__snackyEngine = engine;
    canvas.dataset.snackyPlayReady = "1";

    return () => {
      delete canvas.dataset.snackyPlayReady;
      ro.disconnect();
      engine.destroy();
      delete document.body.dataset.snackyEngineReady;
      delete w.snackyPlanTrainDrawForTest;
      delete w.snackySteer;
      delete w.__snackyEngine;
    };
  }, [level]);

  return (
    <div
      ref={frameRef}
      style={{
        minHeight: "100dvh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "#14102b",
      }}
    >
      <canvas
        ref={canvasRef}
        className="sd-canvas"
        style={{ width: "100%", maxWidth: 430, height: "86dvh", touchAction: "none" }}
      />
    </div>
  );
}