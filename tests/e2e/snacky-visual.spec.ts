import { expect, test } from "@playwright/test";

test.describe("Snacky canvas rendering", () => {
  test("play harness — train pigment through slide", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/snacky/play?level=2", { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForSelector("canvas.sd-canvas[data-snacky-play-ready='1']", { timeout: 60_000 });

    const idlePlan = await page.evaluate(() => {
      const w = window as unknown as {
        snackyPlanTrainDrawForTest: (p: "over" | "under") => {
          L: number;
          links: number[];
          headOnPass: boolean;
          missedLinks: number[];
          maxArcLinkDev?: number;
          offRoadVerts?: number;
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
        unaccounted,
        maxArcLinkDev: over.maxArcLinkDev ?? 0,
        offRoadVerts: over.offRoadVerts ?? 0,
        headBodyGap:
          over.headOnPass && over.L > 1 && !over.links.includes(1) && !under.links.includes(1),
      };
    });

    expect(idlePlan.L).toBeGreaterThanOrEqual(1);
    expect(idlePlan.headBodyGap).toBe(false);
    expect(idlePlan.unaccounted).toBe(0);
    expect(idlePlan.maxArcLinkDev).toBeLessThan(0.15);
    expect(idlePlan.offRoadVerts).toBe(0);

    await page.screenshot({ path: "test-results/visual-evidence/l2-idle.png" });

    const canvas = page.locator("canvas.sd-canvas");
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();
    const cy = box!.height * 0.55;

    const dirs = [1, 2, 3] as const;
    for (let di = 0; di < dirs.length; di++) {
      await canvas.hover({ position: { x: box!.width * 0.45, y: cy } });
      await page.mouse.down();
      await page.mouse.move(box!.x + box!.width * (0.45 + di * 0.12), box!.y + cy - 40, { steps: 12 });
      await page.mouse.up();
      await page.waitForTimeout(650);
      await page.screenshot({ path: `test-results/visual-evidence/l2-swipe-${di}.png` });
    }

    const pigment = await page.evaluate(() => {
      const c = document.querySelector("canvas.sd-canvas");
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
    expect(pigment.purple, "train pigment on canvas").toBeGreaterThan(80);
  });
});