# Games

Next.js site that lists the games we ship. **Snacky Dash** lives at [`/snacky`](http://localhost:3000/snacky).

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) for the game list.

## Add a game

1. Build the game under `app/` and `components/`.
2. Add an entry in `lib/games.ts`.

## Snacky levels

```bash
node scripts/gen-snacky-levels.mjs
node scripts/gen-complex-levels.mjs
node scripts/check-snacky-levels.mts
```