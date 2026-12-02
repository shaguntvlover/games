"use client";

import { useEffect, useRef } from "react";
import { SnackyEngine } from "@/lib/snacky/engine";

export default function FruitCatalog({ onClose }: { onClose: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;

    const engine = new SnackyEngine(canvas, () => {});
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const fit = () => {
      engine.resize(wrap.clientWidth, wrap.clientHeight, dpr);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(wrap);

    let raf = 0;
    const loop = (now: number) => {
      engine.setAnimTime(now / 1000);
      engine.renderFruitCatalog();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      engine.destroy();
    };
  }, []);

  return (
    <div className="sd-overlay sd-overlay--top sd-catalog">
      <h2 className="sd-h2 sd-catalog__title">What each fruit looks like</h2>
      <p className="sd-sub sd-catalog__sub">The colored bar is the crate stripe in-game.</p>
      <div ref={wrapRef} className="sd-catalog__canvas-wrap">
        <canvas ref={canvasRef} className="sd-catalog__canvas" />
      </div>
      <button type="button" className="sd-btn sd-btn--main" onClick={onClose} autoFocus>
        Back
      </button>
    </div>
  );
}