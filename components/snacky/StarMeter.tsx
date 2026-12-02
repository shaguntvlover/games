import { giftReady, type Booster } from "@/lib/snacky/rewards";

const NAME: Record<Booster, string> = { shuffle: "🔀 Shuffle", undo: "↩︎ Undo", magnet: "🧲 Magnet" };

interface Props {
  /** Stars collected toward the gift. */
  filled: number;
  /** Stars the gift needs: 3, 6, 9, 12 or 15. */
  goal: number;
  /** How many of the filled stars were just earned, so they pop in. */
  fresh?: number;
  /** The booster the gift pays. */
  next: Booster;
  /** When the gift is full and this is set, the gift is a button that opens it. */
  onOpen?: () => void;
  compact?: boolean;
}

/** Stars that lead to a gift box. The gift needs 3 to 15 stars, and the number changes after each gift. */
export default function StarMeter({ filled, goal, fresh = 0, next, onOpen, compact = false }: Props) {
  const full = giftReady(filled, goal);
  const shown = Math.min(filled, goal);
  const left = goal - filled;
  const label = full ? (onOpen ? `Tap the gift to open it: a free ${NAME[next]}` : `Gift ready: a free ${NAME[next]}`) : `${left} more ★ for a free ${NAME[next]}`;
  const many = goal > 9;
  return (
    <div
      className={`sd-meter${full ? " sd-meter--full" : ""}${compact ? " sd-meter--compact" : ""}${many ? " sd-meter--many" : ""}`}
      role="group"
      aria-label={`${shown} of ${goal} stars. ${label}`}
    >
      <div className="sd-meter__row">
        {Array.from({ length: goal }, (_, i) => {
          const on = i < shown;
          const isNew = on && i >= shown - fresh;
          return (
            <span
              key={i}
              aria-hidden="true"
              className={`sd-meter__star${on ? " on" : ""}${isNew ? " new" : ""}`}
              style={isNew ? { animationDelay: `${(i - (shown - fresh)) * 0.15 + 0.3}s` } : undefined}
            >
              ★
            </span>
          );
        })}
        <span className="sd-meter__line" aria-hidden="true" />
        {full && onOpen ? (
          <button className="sd-meter__gift sd-meter__gift--btn" onClick={onOpen} aria-label={`Open the gift: free ${NAME[next]}`}>
            🎁
          </button>
        ) : (
          <span className="sd-meter__gift" aria-hidden="true">
            🎁
          </span>
        )}
      </div>
      <div className="sd-meter__label">{label}</div>
    </div>
  );
}
