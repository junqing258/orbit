import fs from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const SYSTEM_CHROME_MAC =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const useSystemChrome =
  !process.env.CI && fs.existsSync(SYSTEM_CHROME_MAC);

export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/helpers/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://127.0.0.1:1420",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    viewport: { width: 1360, height: 860 },
  },
  expect: {
    // 每个用例都会启动独立 daemon 和 mock Codex，并行满载时首轮响应可能超过 5 秒。
    timeout: 10_000,
  },
  projects: [
    {
      name: "desktop-chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(useSystemChrome ? { channel: "chrome" } : {}),
      },
    },
  ],
  webServer: {
    command: "pnpm dev --host 127.0.0.1 --port 1420",
    url: "http://127.0.0.1:1420",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
