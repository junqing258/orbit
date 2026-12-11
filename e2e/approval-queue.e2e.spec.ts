import { expect, test, type Locator, type Page } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

async function emitApprovals(page: Page, count: number) {
  await page.evaluate((count) => {
    const api = (window as unknown as { __ORBIT_E2E__: { emitEvent: (event: string, payload: unknown) => void } }).__ORBIT_E2E__;
    for (let i = 0; i < count; i++) {
      api.emitEvent("agent:approval_requested", {
        approvalId: `layout-${i}`, runtimeId: "rt-e2e-1", sessionId: "sess-initial", taskId: "task-layout",
        kind: "item/commandExecution/requestApproval",
        summary: i === 0 ? "" : `审批命令 ${i}\n${"长命令内容/".repeat(100)}`,
        detail: { reason: "", command: "pnpm test -- approval-content" },
      });
    }
  }, count);
}

async function expectContained(panel: Locator) {
  const dimensions = await panel.evaluate((element) => {
    const panel = element.getBoundingClientRect();
    const list = element.querySelector("ol")!;
    const bounds = list.getBoundingClientRect();
    return { panelBottom: panel.bottom, listBottom: bounds.bottom, listTop: bounds.top, panelTop: panel.top,
      client: list.clientHeight, scroll: list.scrollHeight, width: list.clientWidth, scrollWidth: list.scrollWidth };
  });
  expect(dimensions.listBottom).toBeLessThanOrEqual(dimensions.panelBottom);
  expect(dimensions.listTop).toBeGreaterThanOrEqual(dimensions.panelTop);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  expect(dimensions.scroll).toBeGreaterThan(dimensions.client);
}

for (const width of [1360, 760]) {
  test(`审批内容和滚动边界：${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await installOrbitTauriE2E(page);
    await page.goto("/");
    await expect(page.getByPlaceholder("和 Codex 一起工作")).toBeVisible();
    await emitApprovals(page, 8);
    const panel = page.getByRole("region", { name: "权限审批请求" });
    const content = panel.locator("pre").first();
    await expect(content).toHaveText("pnpm test -- approval-content");
    // Visibility alone permits a one-pixel clipped element. Check the actual text line fits.
    const metrics = await content.evaluate(el => ({ height: el.clientHeight, line: parseFloat(getComputedStyle(el).lineHeight) }));
    expect(metrics.height).toBeGreaterThanOrEqual(metrics.line + 8);
    await expectContained(panel);
    await panel.locator("ol").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(panel.locator("li").last().getByRole("button", { name: "拒绝", exact: true })).toBeInViewport();
    for (const button of await panel.locator("li").first().getByRole("button").all()) {
      expect((await button.boundingBox())!.height).toBeLessThanOrEqual(24);
    }
  });
}

test("审批决策发送正确 ID，处理一条后保留其他审批内容", async ({ page }) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByPlaceholder("和 Codex 一起工作")).toBeVisible();
  await emitApprovals(page, 2);
  const panel = page.getByRole("region", { name: "权限审批请求" });
  await panel.locator("li").nth(1).getByRole("button", { name: "本会话允许" }).click();
  await expect(panel.locator("li")).toHaveCount(1);
  await expect(panel.locator("pre")).toHaveText("pnpm test -- approval-content");
  const decisions = await page.evaluate(() => (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{cmd: string; args: unknown}> } }).__ORBIT_E2E__.getCommandLog().filter(c => c.cmd === "agent_respond_approval"));
  expect(decisions).toHaveLength(1);
  expect(decisions[0].args).toMatchObject({ approvalId: "layout-1", decision: "accept_for_session" });
  await panel.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(panel).toBeHidden();
});

test("排队任务支持滚动、暂停、编辑、移除和继续发送", async ({ page }) => {
  await installOrbitTauriE2E(page, { initialSessionStatus: "running" });
  await page.goto("/");
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await expect(input).toBeVisible();
  for (let i = 1; i <= 10; i++) {
    await input.fill(`排队任务 ${i} ${"任务说明".repeat(20)}`);
    await input.press("Enter");
  }
  const panel = page.getByRole("region", { name: "待发送消息队列" });
  await expect(panel.locator("li")).toHaveCount(10);
  await expectContained(panel);
  await panel.getByRole("button", { name: "暂停队列" }).click();
  await expect(panel).toContainText("队列已暂停");
  await panel.getByRole("button", { name: "编辑排队消息 1", exact: true }).click();
  await panel.getByRole("textbox", { name: "编辑排队消息" }).fill("修改后的任务");
  await panel.getByRole("button", { name: "保存排队消息" }).click();
  await expect(panel).toContainText("修改后的任务");
  await panel.getByRole("button", { name: "移除排队消息 2", exact: true }).click();
  await expect(panel.locator("li")).toHaveCount(9);
  await panel.locator("ol").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(panel.locator("li").last()).toBeInViewport();
  for (const button of await panel.locator("li").last().getByRole("button").all()) {
    expect((await button.boundingBox())!.height).toBeLessThanOrEqual(24);
  }
  await panel.getByRole("button", { name: "继续队列" }).click();
  await expect(panel.getByRole("button", { name: "暂停队列" })).toBeVisible();
});
