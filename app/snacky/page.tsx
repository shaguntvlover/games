import type { Metadata, Viewport } from "next";
import SnackyGame from "@/components/snacky/SnackyGame";
import "./snacky.css";

export const metadata: Metadata = {
  title: "Snacky Dash – fruit train puzzle",
  description: "Steer the train, collect fruit and deliver each color to its crate. No ads. No lives.",
  manifest: "/snacky/manifest.webmanifest",
  icons: {
    icon: "/snacky/icon-192.png",
    apple: "/snacky/apple-touch-icon.png",
  },
  appleWebApp: {
    capable: true,
    title: "Snacky",
    statusBarStyle: "black-translucent",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#14102b",
};

export default function SnackyPage() {
  return <SnackyGame />;
}
