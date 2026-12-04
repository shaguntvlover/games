"use client";

import { useSearchParams } from "next/navigation";
import SnackyPlayHarness from "@/components/snacky/SnackyPlayHarness";

export default function SnackyPlayClient() {
  const sp = useSearchParams();
  const level = Math.max(1, Number(sp.get("level")) || 2);
  return <SnackyPlayHarness level={level} />;
}