import Link from "next/link";
import { games } from "@/lib/games";
import GameCard from "./GameCard";

export default function GamesHub() {
  return (
    <div className="games-page">
      <header className="games-header page-width">
        <Link href="/" className="games-header__brand">
          Games
        </Link>
      </header>

      <main className="games-main">
        <section className="games-hero page-width">
          <p className="eyebrow">Play</p>
          <h1 className="games-hero__title">
            Games we <em>build</em>
          </h1>
          <p className="games-hero__sub">Small games, no clutter — pick one and play.</p>
        </section>

        <section className="games-grid page-width" aria-label="Our games">
          <ul className="games-grid__list">
            {games.map((game) => (
              <li key={game.slug}>
                <GameCard game={game} />
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer className="games-footer page-width">
        <p>More games on the way.</p>
      </footer>
    </div>
  );
}