import { expect, test } from "./helpers/fixtures";

test("请求路由调试显示真实一轮请求的模型与配置来源", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  await page.getByPlaceholder("和 Orbit 一起工作").fill("[REPLY]ok");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("ok", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "展开/收起工作区详情", exact: true }).click();
  await page.getByRole("tab", { name: /Runtime/ }).click();
  const diagnostics = page.getByRole("region", { name: "请求路由调试" });
  await expect(diagnostics).toBeVisible();
  await expect(diagnostics.getByText("当前会话最近 20 次请求", { exact: false })).toBeVisible();
  // 真实一轮 turn 只会在记录里留下一条诊断；配置一致时不应报警。
  await expect(diagnostics.getByText("mock-model").first()).toBeVisible();
  await expect(diagnostics.getByText("独立内核配置")).toBeVisible();
  await expect(diagnostics.getByRole("alert")).toHaveCount(0);
  await diagnostics.getByRole("button", { name: "刷新请求路由" }).click();
  await expect(diagnostics.getByText("mock-model").first()).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("request-diagnostics.png") });
});
