export type GameEntry = {
  slug: string;
  href: string;
  title: string;
  tagline: string;
  description: string;
  icon: string;
  accent: string;
  available: boolean;
};

/** Catalog on the home page — add new entries here as we ship games. */
export const games: GameEntry[] = [
  {
    slug: "snacky-dash",
    href: "/snacky",
    title: "Snacky Dash",
    tagline: "Fruit train puzzle",
    description:
      "Steer the purple train through hedge mazes, collect colored fruit, and deliver each hue to its crate. No ads. No lives.",
    icon: "/snacky/icon-192.png",
    accent: "#6d63b5",
    available: true,
  },
];