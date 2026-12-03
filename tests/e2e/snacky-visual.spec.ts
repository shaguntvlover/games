import { expect, test } from "@playwright/test";

/** Sample train purple/violet pixels (excludes gray road and green grass). */
function countSnakePurple(data: Uint8ClampedArray) {
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const a = data[i + 3]!;
    if (a < 40) continue;
    if (b > 160 && r > 70 && g > 40 && g < 200) n++;
  }
  return n;
}

test.describe("Snacky canvas rendering", () => {
  test("level 2 — no head/body gap; canvas shows train pigment", async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/snacky?maze=complex&level=2", { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForSelector("canvas.sd-canvas", { timeout: 30_000 });
    await page.waitForFunction(
      () => typeof (window as unknown as { snackyPlanTrainDrawForTest?: unknown }).snackyPlanTrainDrawForTest === "function",
      { timeout: 60_000 },
    );

    const idlePlan = await page.evaluate(() => {
      const w = window as unknown as {
        snackyPlanTrainDrawForTest: (p: "over" | "under") => {
          L: number;
          links: number[];
          headOnPass: boolean;
          missedLinks: number[];
        };
      };
      const over = w.snackyPlanTrainDrawForTest("over");
      const under = w.snackyPlanTrainDrawForTest("under");
      const accounted = new Set([...over.links, ...under.links]);
      let unaccounted = 0;
      for (let i = 1; i < over.L; i++) {
        if (over.missedLinks.includes(i)) continue;
        if (!accounted.has(i)) unaccounted++;
      }
      return {
        L: over.L,
        overLinks: over.links.length,
        underLinks: under.links.length,
        headOnPass: over.headOnPass,
        unaccounted,
        headBodyGap:
          over.headOnPass && over.L > 1 && !over.links.includes(1) && !under.links.includes(1),
      };
    });

    expect(idlePlan.L).toBeGreaterThan(1);
    expect(idlePlan.headBodyGap).toBe(false);
    expect(idlePlan.unaccounted).toBe(0);
    expect(idlePlan.overLinks + idlePlan.underLinks).toBeGreaterThanOrEqual(idlePlan.L - 1);

    const canvas = page.locator("canvas").first();
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();
    const cy = box!.height * 0.55;
    await canvas.hover({ position: { x: box!.width * 0.45, y: cy } });
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.8, box!.y + cy, { steps: 14 });
    await page.mouse.up();
    await page.waitForTimeout(1000);

    const afterSlide = await page.evaluate(() => {
      const w = window as unknown as {
        snackyPlanTrainDrawForTest: (p: "over" | "under") => {
          L: number;
          links: number[];
          headOnPass: boolean;
          missedLinks: number[];
        };
      };
      const over = w.snackyPlanTrainDrawForTest("over");
      const under = w.snackyPlanTrainDrawForTest("under");
      const accounted = new Set([...over.links, ...under.links]);
      let unaccounted = 0;
      for (let i = 1; i < over.L; i++) {
        if (over.missedLinks.includes(i)) continue;
        if (!accounted.has(i)) unaccounted++;
      }
      return {
        unaccounted,
        headBodyGap:
          over.headOnPass && over.L > 1 && !over.links.includes(1) && !under.links.includes(1),
      };
    });
    expect(afterSlide.headBodyGap).toBe(false);
    expect(afterSlide.unaccounted).toBe(0);

    await page.screenshot({
      path: "test-results/visual-evidence/l2-after-slide.png",
      fullPage: false,
    });

    const pigment = await page.evaluate(() => {
      const c = document.querySelector("canvas");
      if (!c) return { purple: 0, w: 0, h: 0 };
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return { purple: 0, w: c.width, h: c.height };
      const img = ctx.getImageData(0, 0, c.width, c.height);
      let purple = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        const r = img.data[i]!;
        const g = img.data[i + 1]!;
        const b = img.data[i + 2]!;
        const a = img.data[i + 3]!;
        if (a < 40) continue;
        if (b > 160 && r > 70 && g > 40 && g < 200) purple++;
      }
      return { purple, w: c.width, h: c.height };
    });
    expect(pigment.w).toBeGreaterThan(100);
    expect(pigment.purple, "train pigment pixels on framebuffer").toBeGreaterThan(80);
  });
});