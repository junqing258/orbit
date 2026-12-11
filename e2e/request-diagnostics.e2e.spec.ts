import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("请求路由调试显示 Codex 配置与 HTTP 地址的不一致", async ({ page }) => {
  await installOrbitTauriE2E(page, {
    requestRoutes: [{
      runtimeId: "rt-diagnostic", sessionId: "sess-initial", taskId: "task-diagnostic",
      nativeSessionId: "thread-e2e-1", nativeTurnId: "turn-diagnostic",
      providerId: "ccswitch:deepseek", configVersion: "v-diagnostic", model: "deepseek-flash",
      selectedBaseUrl: "https://api.deepseek.com", modelProvider: "orbit_session",
      effectiveBaseUrl: "https://api.deepseek.com/", endpoint: "https://api.deepseek.com/responses",
      configSource: "codex_config", observedEndpoint: "https://www.juapi.net/v1/responses",
      status: "failed", startedAt: Date.now(), finishedAt: Date.now(),
    }],
  });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "请求路由调试" })).toHaveCount(0);
  await page.getByRole("button", { name: "展开/收起工作区详情", exact: true }).click();
  await page.getByRole("tab", { name: /Runtime/ }).click();
  const diagnostics = page.getByRole("region", { name: "请求路由调试" });
  await expect(diagnostics).toBeVisible();
  await expect(diagnostics.getByText("https://api.deepseek.com/responses", { exact: true })).toBeVisible();
  await expect(diagnostics.getByText("https://www.juapi.net/v1/responses", { exact: true })).toBeVisible();
  await expect(diagnostics.getByRole("alert")).toHaveText("请求地址与配置不一致");
  await diagnostics.getByRole("button", { name: "刷新请求路由" }).click();
  await expect(diagnostics.getByText("task-diagnostic")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("request-diagnostics.png") });
});
