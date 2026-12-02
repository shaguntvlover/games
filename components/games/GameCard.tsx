import Image from "next/image";
import Link from "next/link";
import type { CSSProperties } from "react";
import type { GameEntry } from "@/lib/games";

type Props = {
  game: GameEntry;
};

export default function GameCard({ game }: Props) {
  const inner = (
    <article
      className={`games-card${game.available ? "" : " games-card--soon"}`}
      style={{ "--game-accent": game.accent } as CSSProperties}
    >
      <div className="games-card__icon">
        <Image src={game.icon} alt="" width={96} height={96} />
      </div>
      <div className="games-card__body">
        <p className="games-card__tag">{game.tagline}</p>
        <h2 className="games-card__title">{game.title}</h2>
        <p className="games-card__desc">{game.description}</p>
        <span className="games-card__cta">{game.available ? "Play →" : "Coming soon"}</span>
      </div>
    </article>
  );

  if (!game.available) {
    return inner;
  }

  return (
    <Link href={game.href} className="games-card__link">
      {inner}
    </Link>
  );
}