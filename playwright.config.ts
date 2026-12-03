import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "http://127.0.0.1:3000",
    viewport: { width: 430, height: 860 },
  },
  webServer: {
    command: "npm run dev",
    url: "http://127.0.0.1:3000/snacky",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});