// Short vibration patterns for Snacky Dash. Uses the Vibration API (mainly Android Chrome;
// iOS Safari often ignores it unless the page is installed as a PWA).

export type HapticKind =
  | "tap" // swipe registered, undo, UI
  | "nibble" // ate one fruit (throttled)
  | "deliver" // fruit into crate
  | "crate" // crate filled and replaced
  | "thud" // board removed
  | "shuffle"
  | "magnet"
  | "crash"
  | "win";

const PATTERNS: Record<HapticKind, number | number[]> = {
  tap: 8,
  nibble: 4,
  deliver: [10, 35, 16],
  crate: [18, 28, 22],
  thud: 24,
  shuffle: [6, 18, 6, 18, 10],
  magnet: 18,
  crash: [35, 45, 70, 40, 35],
  win: [12, 35, 12, 35, 20, 45, 60],
};

const STORAGE_KEY = "snacky-dash:haptics:v1";

let enabled = true;
let lastNibble = 0;
const NIBBLE_GAP_MS = 48;

export function loadHapticsEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return true;
    return raw !== "0";
  } catch {
    return true;
  }
}

export function setHapticsEnabled(on: boolean) {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function hapticsEnabled() {
  return enabled;
}

enabled = loadHapticsEnabled();

/** Fire a haptic. No-op when disabled or unsupported. */
export function haptic(kind: HapticKind) {
  if (!enabled || typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (kind === "nibble") {
    if (now - lastNibble < NIBBLE_GAP_MS) return;
    lastNibble = now;
  }
  const pattern = PATTERNS[kind];
  try {
    navigator.vibrate(pattern);
  } catch {
    /* unsupported */
  }
}