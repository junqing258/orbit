import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e-live",
  outputDir: "./test-results/live",
  workers: 1,
  retries: 0,
  timeout: 420_000,
  reporter: "list",
});
