import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e-desktop",
  testMatch: "**/*.spec.ts",
  globalSetup: "./e2e-desktop/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Electron launches its own window and daemon; keep memory bounded.
  workers: 1,
  timeout: 60_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    viewport: { width: 1360, height: 860 },
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  expect: {
    timeout: 15_000,
  },
});
