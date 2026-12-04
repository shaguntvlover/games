import { Suspense } from "react";
import SnackyPlayClient from "./SnackyPlayClient";

/** Deterministic harness route: /snacky/play?level=2 (bypasses menu for visual tests). */
export default function SnackyPlayPage() {
  return (
    <Suspense fallback={<div style={{ minHeight: "100dvh", background: "#14102b" }} />}>
      <SnackyPlayClient />
    </Suspense>
  );
}