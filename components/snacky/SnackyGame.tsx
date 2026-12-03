"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { BOARD_COST, SnackyEngine, useMaze, type Phase, type Summary } from "@/lib/snacky/engine";
import { haptic, loadHapticsEnabled, setHapticsEnabled } from "@/lib/snacky/haptics";
import { levelBadge } from "@/lib/snacky/juice";
import { FIRST_GIFT_GOAL, GIFT_MAX, GIFT_STEP, boosterAt, earnStars, legacyMeter, openGift, totalStars, type Booster, type Earned } from "@/lib/snacky/rewards";
import FruitCatalog from "./FruitCatalog";
import StarMeter from "./StarMeter";

type View = Phase | "levels" | "fruits";

interface Progress {
  unlocked: number;
  stars: Record<number, number>;
  eaten: number;
  coins: number;
  shuffles: number;
  /** Undo charges. Earned like shuffles: one per first 3-star clear, and each press uses one. */
  undos: number;
  /** Magnet charges. Earned from star rewards; each one pulls nearby fruit into its crates for 5 seconds. */
  magnets: number;
  /** Stars collected toward the current gift. */
  giftStars: number;
  /** Stars the current gift needs: 3, 6, 9, 12 or 15. It is re-rolled only when the gift is opened. */
  giftGoal: number;
  /** Gifts opened so far. They pay Magnet, Shuffle, Undo in turn. */
  gifts: number;
}

/** The complex set is the main game. ?maze=standard plays the original 100 levels, with its own saved progress. */
const standardMaze = () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("maze") === "standard";
const OLD_KEY = "snacky-dash:maze:v3";
const storageKey = () => (standardMaze() ? OLD_KEY : "snacky-dash:complex:v1");
const START_COINS = 0;
const EMPTY: Progress = { unlocked: 1, stars: {}, eaten: 0, coins: START_COINS, shuffles: 0, undos: 0, magnets: 0, giftStars: 0, giftGoal: FIRST_GIFT_GOAL, gifts: 0 };

/** Coins paid for finishing a level, whatever the stars: a base plus a bonus per star. */
const coinsFor = (stars: number) => 10 + 10 * stars;
/** Coins per crate filled, paid on a win and on a loss. */
const COINS_PER_CRATE = 5;
/** Coins to snip the tail after a failed level: the train's fruit goes into its crates and play resumes. */
const SNIP_COST = 1000;
const EMPTY_SUMMARY: Summary = { level: 1, eaten: 0, total: 0, delivered: 0, crashes: 0, stars: 0, stuck: false, newCrates: 0, newEaten: 0 };

function loadProgress(): Progress {
  try {
    const raw = localStorage.getItem(storageKey());
    if (!raw) {
      // First time on the complex set: levels and coins start over at 0. Shuffles still carry across.
      const old = storageKey() !== OLD_KEY ? localStorage.getItem(OLD_KEY) : null;
      if (!old) return EMPTY;
      const o = JSON.parse(old) as Partial<Progress>;
      return { ...EMPTY, shuffles: Math.max(0, Number(o.shuffles) || 0) };
    }
    const p = JSON.parse(raw) as Partial<Progress> & { starRewards?: number };
    const stars: Record<number, number> = p.stars && typeof p.stars === "object" ? p.stars : {};
    let gift = { giftStars: 0, giftGoal: 0, gifts: 0 };
    const goal = Number(p.giftGoal);
    if (goal > 0) {
      // Keep the saved goal, snapped to the allowed 3, 6, 9, 12, 15.
      gift = {
        giftGoal: Math.min(GIFT_MAX, Math.max(GIFT_STEP, Math.round(goal / GIFT_STEP) * GIFT_STEP)),
        giftStars: Math.max(0, Number(p.giftStars) || 0),
        gifts: Math.max(0, Number(p.gifts) || 0),
      };
    } else {
      // Saved before random goals: roll one goal now and save it, so it stays put until the gift is opened.
      gift = legacyMeter(stars, Math.max(0, Number(p.starRewards) || 0));
    }
    const out: Progress = {
      unlocked: Math.max(1, Number(p.unlocked) || 1),
      stars,
      eaten: Number(p.eaten) || 0,
      coins: p.coins === undefined ? START_COINS : Math.max(0, Number(p.coins) || 0),
      shuffles: Math.max(0, Number(p.shuffles) || 0),
      undos: Math.max(0, Number(p.undos) || 0),
      magnets: Math.max(0, Number(p.magnets) || 0),
      ...gift,
    };
    if (!(goal > 0)) saveProgress(out);
    return out;
  } catch {
    return EMPTY;
  }
}

function saveProgress(p: Progress) {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(p));
  } catch {
    /* storage unavailable: play on without saving */
  }
}

const Stars = ({ n }: { n: number }) => (
  <span className="sd-stars" aria-label={`${n} of 3 stars`}>
    {[1, 2, 3].map((i) => (
      <span key={i} className={i <= n ? "on" : ""}>
        ★
      </span>
    ))}
  </span>
);

const BOOSTER_LINE: Record<Booster, string> = { shuffle: "+1 🔀 Shuffle", undo: "+1 ↩︎ Undo", magnet: "+1 🧲 Magnet" };

const KEY_DIR: Record<string, number> = {
  ArrowUp: 0,
  w: 0,
  W: 0,
  ArrowRight: 1,
  d: 1,
  D: 1,
  ArrowDown: 2,
  s: 2,
  S: 2,
  ArrowLeft: 3,
  a: 3,
  A: 3,
};

export default function SnackyGame() {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<SnackyEngine | null>(null);
  const progressRef = useRef<Progress>(EMPTY);
  const viewRef = useRef<View>("menu");

  const [view, setViewState] = useState<View>("menu");
  const [summary, setSummary] = useState<Summary>(EMPTY_SUMMARY);
  const [progress, setProgress] = useState<Progress>(EMPTY);
  const [muted, setMuted] = useState(false);
  const [haptics, setHaptics] = useState(true);
  const [undoLeft, setUndoLeft] = useState(0);
  /** What the level just cleared paid out, shown on the cleared screen. */
  const [reward, setReward] = useState<Earned | null>(null);
  /** Gifts opened on the cleared screen, shown as a card. */
  const [opened, setOpened] = useState<Booster[]>([]);
  /** A short banner for a gift that was handed over without the player opening it. */
  const [toast, setToast] = useState<string | null>(null);
  /** Whole seconds of magnet left, 0 when it is off. */
  const [magnetLeft, setMagnetLeft] = useState(0);

  const setView = useCallback((v: View) => {
    viewRef.current = v;
    setViewState(v);
  }, []);

  const updateProgress = useCallback((p: Progress) => {
    progressRef.current = p;
    setProgress(p);
    saveProgress(p);
  }, []);

  // engine setup
  useEffect(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame) return;

    const loaded = loadProgress();
    progressRef.current = loaded;
    setProgress(loaded);
    const hapticsOn = loadHapticsEnabled();
    setHaptics(hapticsOn);

    useMaze(standardMaze() ? "standard" : "complex");
    const engine = new SnackyEngine(canvas, (phase, s) => {
      if (phase === "playing" || phase === "paused") {
        setView(phase);
      }
      if (phase === "menu") {
        if (viewRef.current !== "levels") setView("menu");
        return;
      }
      if (phase === "crashed") {
        const p = progressRef.current;
        // A filled crate pays even when the round is lost.
        updateProgress({ ...p, eaten: p.eaten + s.newEaten, coins: p.coins + s.newCrates * COINS_PER_CRATE });
        engineRef.current?.markPaid();
      }
      if (phase === "complete") {
        const p = progressRef.current;
        // Every finished round pays coins. Boosters only come from stars: a level's first 3-star clear pays a
        // Shuffle and an Undo, and new stars fill the gift meter (see lib/snacky/rewards.ts).
        const { stars, earned } = earnStars(p.stars, s.level, s.stars);
        updateProgress({
          unlocked: Math.max(p.unlocked, s.level + 1),
          stars,
          eaten: p.eaten + s.newEaten,
          coins: p.coins + coinsFor(s.stars) + s.newCrates * COINS_PER_CRATE,
          shuffles: p.shuffles + earned.shuffles,
          undos: p.undos + earned.undos,
          magnets: p.magnets,
          giftStars: p.giftStars + earned.gained,
          giftGoal: p.giftGoal,
          gifts: p.gifts,
        });
        setReward(earned);
        setOpened([]);
        engineRef.current?.markPaid();
      }
      setSummary(s);
      setView(phase);
    });
    engineRef.current = engine;
    engine.setUndoListener(setUndoLeft);
    engine.setMagnetListener(setMagnetLeft);
    engine.setBonusCoinListener((n) => {
      if (n <= 0) return;
      const p = progressRef.current;
      updateProgress({ ...p, coins: p.coins + n });
    });

    // Measure the canvas itself: on iPhone it is inset below the notch and above the home bar.
    // Read the notch height from CSS so the HUD clears it on iPhone.
    const safeTopPx = () => {
      const probe = document.createElement("div");
      probe.style.cssText = "position:absolute;visibility:hidden;height:0;padding-top:env(safe-area-inset-top, 0px)";
      frame.appendChild(probe);
      const h = probe.offsetHeight;
      probe.remove();
      return h;
    };
    const fit = () => {
      const r = canvas.getBoundingClientRect();
      engine.setSafeTop(safeTopPx());
      engine.resize(r.width, r.height, Math.min(window.devicePixelRatio || 1, 3));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(canvas);
    window.addEventListener("orientationchange", fit);
    engine.toMenu(loaded.unlocked);
    engine.mount();
    if (typeof window !== "undefined") {
      const w = window as unknown as {
        snackyPlanTrainDrawForTest?: (pass: "over" | "under") => ReturnType<SnackyEngine["planTrainDrawForTest"]>;
        snackySteer?: (d: number) => void;
      };
      w.snackyPlanTrainDrawForTest = (pass) => engine.planTrainDrawForTest(pass);
      w.snackySteer = (d) => engine.steer(d);
      document.body.dataset.snackyEngineReady = "1";
    }

    // Deep link: /snacky?level=12 opens that level directly.
    const wanted = Number(new URLSearchParams(window.location.search).get("level"));
    if (Number.isInteger(wanted) && wanted >= 1) {
      setView("playing");
      engine.start(wanted);
    }

    const onVisibility = () => {
      if (document.hidden) engine.pause();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      ro.disconnect();
      engine.destroy();
      engineRef.current = null;
    };
  }, [setView, updateProgress]);

  /** Opens the gift if the meter is full: the booster is added and the next goal is rolled. Returns it, or null. */
  const claimGift = useCallback((): Booster | null => {
    const p = progressRef.current;
    const r = openGift({ giftStars: p.giftStars, giftGoal: p.giftGoal, gifts: p.gifts });
    if (!r) return null;
    updateProgress({
      ...p,
      ...r.meter,
      shuffles: p.shuffles + (r.booster === "shuffle" ? 1 : 0),
      undos: p.undos + (r.booster === "undo" ? 1 : 0),
      magnets: p.magnets + (r.booster === "magnet" ? 1 : 0),
    });
    return r.booster;
  }, [updateProgress]);

  /** The player taps the gift on the cleared screen. */
  const openGiftNow = useCallback(() => {
    const b = claimGift();
    if (b) setOpened((o) => [...o, b]);
  }, [claimGift]);

  /** Opens a waiting gift from the menu or level picker, with a banner. */
  const openGiftToast = useCallback(() => {
    const b = claimGift();
    if (b) setToast(`🎁 Gift opened: ${BOOSTER_LINE[b]}`);
  }, [claimGift]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const play = useCallback(
    (n: number, fresh = true) => {
      // Leaving the cleared screen without opening the gift still hands it over.
      if (viewRef.current === "complete") {
        const b = claimGift();
        if (b) setToast(`🎁 Gift opened: ${BOOSTER_LINE[b]}`);
      }
      setView("playing");
      engineRef.current?.start(n, fresh);
    },
    [setView, claimGift],
  );

  const toMenu = useCallback(() => {
    setView("menu");
    engineRef.current?.toMenu(progressRef.current.unlocked);
  }, [setView]);

  const retry = useCallback(() => {
    setView("playing");
    engineRef.current?.restart();
  }, [setView]);

  /** One undo costs one charge, and only when the engine actually takes a swipe back. Reads refs, so it is safe in the key handler. */
  const undo = useCallback(() => {
    const p = progressRef.current;
    if (viewRef.current !== "playing" || p.undos <= 0) return;
    if (engineRef.current?.undo()) updateProgress({ ...progressRef.current, undos: progressRef.current.undos - 1 });
  }, [updateProgress]);

  /** Switch the magnet on. It costs one charge, and only when the engine actually turns it on. */
  const magnet = useCallback(() => {
    const p = progressRef.current;
    if (viewRef.current !== "playing" || p.magnets <= 0) return;
    if (engineRef.current?.activateMagnet()) updateProgress({ ...progressRef.current, magnets: progressRef.current.magnets - 1 });
  }, [updateProgress]);

  // keyboard
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      const e = engineRef.current;
      if (!e) return;
      const v = viewRef.current;
      const tag = (ev.target as HTMLElement | null)?.tagName;
      const isPause = ev.key === "p" || ev.key === "P" || ev.key === "Escape";

      if (v === "playing" && (ev.key === "u" || ev.key === "U") && !ev.repeat) {
        ev.preventDefault();
        undo();
        return;
      }
      if (v === "playing" && (ev.key === "m" || ev.key === "M") && !ev.repeat) {
        ev.preventDefault();
        magnet();
        return;
      }
      if (v === "playing") {
        if (isPause) {
          e.pause();
          ev.preventDefault();
          return;
        }
        const d = KEY_DIR[ev.key];
        if (d !== undefined) {
          ev.preventDefault();
          e.steer(d);
        }
        return;
      }
      if (v === "paused" && isPause) {
        e.resume();
        ev.preventDefault();
        return;
      }
      if (v === "levels" && ev.key === "Escape") {
        toMenu();
        return;
      }
      if (v === "crashed" && (ev.key === "Enter" || ev.key === " ") && tag !== "BUTTON") {
        ev.preventDefault();
        if (!ev.repeat) retry();
        return;
      }
      if (v === "complete" && (ev.key === "Enter" || ev.key === " ") && tag !== "BUTTON") {
        ev.preventDefault();
        if (!ev.repeat) play(e.level + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [play, retry, toMenu, undo, magnet]);

  // keep the board price tags in sync with the coin balance
  useEffect(() => {
    engineRef.current?.setCoins(progress.coins);
  }, [progress.coins]);

  const snipTail = () => {
    const p = progressRef.current;
    const e = engineRef.current;
    if (viewRef.current !== "crashed" || !e || p.coins < SNIP_COST) return;
    // Charge first, so a win straight after the snip pays out on top of the new balance.
    updateProgress({ ...p, coins: p.coins - SNIP_COST });
    if (!e.snipTail()) updateProgress({ ...progressRef.current, coins: progressRef.current.coins + SNIP_COST });
  };

  const useShuffle = () => {
    const p = progressRef.current;
    if (view !== "playing" || p.shuffles <= 0) return;
    if (engineRef.current?.shuffle()) updateProgress({ ...p, shuffles: p.shuffles - 1 });
  };

  // swipe to steer; a short tap on a board pays coins to remove it
  const touch = useRef<{ x: number; y: number; fired: boolean } | null>(null);
  const onPointerDown = (ev: React.PointerEvent) => {
    touch.current = { x: ev.clientX, y: ev.clientY, fired: false };
  };
  const onPointerMove = (ev: React.PointerEvent) => {
    const t = touch.current;
    const e = engineRef.current;
    if (!t || t.fired || !e) return;
    const dx = ev.clientX - t.x;
    const dy = ev.clientY - t.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 24) return;
    t.fired = true;
    if (Math.abs(dx) > Math.abs(dy)) e.steer(dx > 0 ? 1 : 3);
    else e.steer(dy > 0 ? 2 : 0);
  };
  const onPointerUp = (ev: React.PointerEvent) => {
    const t = touch.current;
    touch.current = null;
    const e = engineRef.current;
    if (!t || t.fired || !e || viewRef.current !== "playing") return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cell = e.cellAt(ev.clientX - rect.left, ev.clientY - rect.top);
    const p = progressRef.current;
    if (e.hasBoard(cell) && p.coins >= BOARD_COST && e.unblock(cell)) {
      updateProgress({ ...p, coins: p.coins - BOARD_COST });
    }
  };

  const toggleMute = () => {
    setMuted((m) => {
      engineRef.current?.setMuted(!m);
      return !m;
    });
  };

  const toggleHaptics = () => {
    setHaptics((on) => {
      const next = !on;
      setHapticsEnabled(next);
      if (next) haptic("tap");
      return next;
    });
  };

  const levelCount = Math.max(12, Math.ceil((progress.unlocked + 3) / 4) * 4);
  const starTotal = totalStars(progress.stars);
  const nextBooster: Booster = boosterAt(progress.gifts + 1);

  return (
    <div className="sd-page">
      <div className="sd-frame" ref={frameRef}>
        <canvas
          ref={canvasRef}
          className="sd-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />

        {(view === "playing" || view === "paused") && (
          <div className="sd-topbtns">
            <button className="sd-icon" onClick={toggleHaptics} aria-label={haptics ? "Turn vibration off" : "Turn vibration on"}>
              {haptics ? "📳" : "📴"}
            </button>
            <button className="sd-icon" onClick={toggleMute} aria-label={muted ? "Unmute" : "Mute"}>
              {muted ? "🔇" : "🔊"}
            </button>
            <button
              className="sd-icon"
              onClick={() => (view === "playing" ? engineRef.current?.pause() : engineRef.current?.resume())}
              aria-label={view === "playing" ? "Pause" : "Resume"}
            >
              {view === "playing" ? "⏸" : "▶"}
            </button>
          </div>
        )}

        {(view === "playing" || view === "paused") && <div className="sd-coins">🪙 {progress.coins}</div>}

        {view === "playing" && (
          <div className="sd-boosters">
            <button className="sd-icon sd-boost" onClick={useShuffle} disabled={progress.shuffles <= 0} aria-label="Shuffle">
              🔀 {progress.shuffles}
            </button>
            <button className="sd-icon sd-boost" onClick={undo} disabled={undoLeft <= 0 || progress.undos <= 0} aria-label="Undo last swipe">
              ↩︎ {progress.undos}
            </button>
            <button
              className={`sd-icon sd-boost${magnetLeft > 0 ? " on" : ""}`}
              onClick={magnet}
              disabled={magnetLeft > 0 || progress.magnets <= 0}
              aria-label="Magnet: pull nearby fruit into its crates for 5 seconds"
            >
              🧲 {magnetLeft > 0 ? `${magnetLeft}s` : progress.magnets}
            </button>
          </div>
        )}

        {view === "menu" && (
          <div className="sd-overlay">
            <Link href="/" className="sd-home">
              ← Home
            </Link>
            <h1 className="sd-title">
              Snacky
              <br />
              Dash
            </h1>
            <p className="sd-tag">No ads. No lives. Endless levels.</p>
            <button className="sd-btn sd-btn--main" onClick={() => play(progress.unlocked)} autoFocus>
              {progress.unlocked > 1 ? `Play level ${progress.unlocked}` : "Play"}
            </button>
            <button className="sd-btn" onClick={() => setView("levels")}>
              Levels
            </button>
            <button className="sd-btn" onClick={() => setView("fruits")}>
              Fruit guide
            </button>
            <div className="sd-stats">
              <span>🪙 {progress.coins}</span>
              <span>🍎 {progress.eaten} eaten</span>
              <span>★ {starTotal}</span>
            </div>
            <StarMeter filled={progress.giftStars} goal={progress.giftGoal} next={nextBooster} onOpen={openGiftToast} />
            <p className="sd-help">
              <b>Swipe</b> or <b>arrows</b> to dash until you hit something
              <br />
              Reach a crate to unload that color. Don&apos;t bite your tail.
              <br />
              Tap a wooden board to remove it for {BOARD_COST} 🪙
            </p>
            <div className="sd-menu-tools">
              <button className="sd-icon" onClick={toggleHaptics} aria-label={haptics ? "Turn vibration off" : "Turn vibration on"}>
                {haptics ? "📳" : "📴"}
              </button>
              <button className="sd-icon" onClick={toggleMute} aria-label={muted ? "Unmute" : "Mute"}>
                {muted ? "🔇" : "🔊"}
              </button>
            </div>
          </div>
        )}

        {view === "fruits" && <FruitCatalog onClose={toMenu} />}

        {view === "levels" && (
          <div className="sd-overlay sd-overlay--top">
            <h2 className="sd-h2">Pick a level</h2>
            <StarMeter filled={progress.giftStars} goal={progress.giftGoal} next={nextBooster} onOpen={openGiftToast} compact />
            <div className="sd-grid">
              {Array.from({ length: levelCount }, (_, i) => i + 1).map((n) => {
                const open = n <= progress.unlocked;
                return (
                  <button key={n} className="sd-cell" disabled={!open} onClick={() => play(n)}>
                    <span className="sd-cell__n">{open ? n : "🔒"}</span>
                    {open && <Stars n={progress.stars[n] ?? 0} />}
                  </button>
                );
              })}
            </div>
            <button className="sd-btn" onClick={toMenu}>
              Back
            </button>
          </div>
        )}

        {view === "paused" && (
          <div className="sd-overlay sd-overlay--dim">
            <h2 className="sd-h2">Paused</h2>
            <button className="sd-btn sd-btn--main" onClick={() => engineRef.current?.resume()} autoFocus>
              Resume
            </button>
            <button className="sd-btn" onClick={retry}>
              Restart level
            </button>
            <button className="sd-btn" onClick={toMenu}>
              Menu
            </button>
          </div>
        )}

        {view === "crashed" && (
          <div className="sd-overlay sd-overlay--dim">
            <h2 className="sd-h2">{summary.stuck ? "Level failed 🚧" : "Bit your tail! 💥"}</h2>
            <p className="sd-sub">
              {summary.stuck ? "No moves left. " : ""}Level {summary.level} · 🧺 {summary.delivered} delivered
            </p>
            <button className="sd-btn sd-btn--main" onClick={retry} autoFocus>
              {summary.stuck ? "Restart level" : "Try again"}
            </button>
            <button className="sd-btn" onClick={snipTail} disabled={progress.coins < SNIP_COST}>
              ✂️ Snip the tail · {SNIP_COST} 🪙
            </button>
            <p className="sd-note">
              {progress.coins < SNIP_COST
                ? `Snip the tail needs ${SNIP_COST} 🪙. You have ${progress.coins}.`
                : "Snip sends the train's fruit to its crates and keeps going."}
            </p>
            <button className="sd-btn" onClick={() => setView("levels")}>
              Levels
            </button>
            <p className="sd-note">Unlimited tries. Press Enter to retry.</p>
          </div>
        )}

        {view === "complete" && (
          <div className="sd-overlay sd-overlay--dim sd-overlay--unlock">
            <div className="sd-unlock-rays" aria-hidden />
            <div className="sd-unlock-confetti" aria-hidden />
            <p className="sd-unlock-kicker">UNLOCKED!</p>
            <h2 className="sd-h2">Level {summary.level} cleared!</h2>
            {(() => {
              const badge = levelBadge(summary.level);
              return badge ? <p className="sd-unlock-badge">{badge}</p> : null;
            })()}
            <Stars n={summary.stars} />
            <p className="sd-sub">
              🍎 {summary.eaten}/{summary.total} · 🧺 {summary.delivered} delivered
            </p>
            <p className="sd-sub">+{coinsFor(summary.stars)} 🪙</p>
            {reward?.clear && (
              <div className="sd-reward" role="status">
                <div className="sd-reward__title">🎁 You earned a booster!</div>
                <p className="sd-reward__line">
                  First 3★ clear: <b>+1 🔀 Shuffle</b> and <b>+1 ↩︎ Undo</b>
                </p>
              </div>
            )}
            {opened.length > 0 && (
              <div className="sd-reward" role="status">
                <div className="sd-gift-open">🎁</div>
                <div className="sd-reward__title">Gift opened!</div>
                {opened.map((b, i) => (
                  <p className="sd-reward__line" key={i}>
                    <b>{BOOSTER_LINE[b]}</b>
                  </p>
                ))}
              </div>
            )}
            {reward && (
              <StarMeter
                filled={progress.giftStars}
                goal={progress.giftGoal}
                fresh={opened.length > 0 ? 0 : reward.gained}
                next={nextBooster}
                onOpen={openGiftNow}
                compact
              />
            )}
            <button className="sd-btn sd-btn--main" onClick={() => play(summary.level + 1)} autoFocus>
              Next level →
            </button>
            <button className="sd-btn" onClick={() => play(summary.level)}>
              Replay for more stars
            </button>
            <button
              className="sd-btn"
              onClick={() => {
                const b = claimGift();
                if (b) setToast(`🎁 Gift opened: ${BOOSTER_LINE[b]}`);
                setView("levels");
              }}
            >
              Levels
            </button>
          </div>
        )}

        {toast && (
          <div className="sd-toast" role="status">
            {toast}
          </div>
        )}
      </div>
    </div>
  );
}
