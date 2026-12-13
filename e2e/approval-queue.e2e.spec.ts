import { expect, test, waitForHydration } from "./helpers/fixtures";
import type { E2EDaemon } from "./helpers/daemon";

async function emitApprovals(daemon: E2EDaemon, sessionId: string, count: number) {
  for (let i = 0; i < count; i++) {
    await daemon.emit("agent:approval_requested", {
      approvalId: `layout-${i}`,
      runtimeId: "rt-e2e-layout",
      sessionId,
      taskId: "task-layout",
      kind: "item/commandExecution/requestApproval",
      summary: i === 0 ? "" : `审批命令 ${i}\n${"长命令内容/".repeat(100)}`,
      detail: { reason: "", command: "pnpm test -- approval-content" },
    });
  }
}

test.describe("审批队列布局", () => {
  for (const width of [1360, 760]) {
    test(`审批内容和滚动边界：${width}px`, async ({ page, daemon }) => {
      const workspace = await daemon.seedWorkspace("orbit");
      const session = await daemon.seedSession(workspace.id, "初始研发会话");
      await page.setViewportSize({ width, height: 860 });
      // The first stream:ready triggers a reconnect hydration that replaces
      // pending approvals from the backend. Wait for it to settle before
      // injecting transient approvals, otherwise it can wipe them.
      await page.goto("/");
      await expect(page.getByPlaceholder("和 Codex 一起工作")).toBeVisible();
      await waitForHydration(daemon);
      await emitApprovals(daemon, session.id, 8);
      const panel = page.getByRole("region", { name: "权限审批请求" });
      const content = panel.locator("pre").first();
      await expect(content).toHaveText("pnpm test -- approval-content");
      // Visibility alone permits a one-pixel clipped element. Check the actual text line fits.
      const metrics = await content.evaluate((el) => ({
        height: el.clientHeight,
        line: parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(metrics.height).toBeGreaterThanOrEqual(metrics.line + 8);
      const dimensions = await panel.evaluate((element) => {
        const panel = element.getBoundingClientRect();
        const list = element.querySelector("ol")!;
        const bounds = list.getBoundingClientRect();
        return {
          panelBottom: panel.bottom,
          listBottom: bounds.bottom,
          listTop: bounds.top,
          panelTop: panel.top,
          client: list.clientHeight,
          scroll: list.scrollHeight,
          width: list.clientWidth,
          scrollWidth: list.scrollWidth,
        };
      });
      expect(dimensions.listBottom).toBeLessThanOrEqual(dimensions.panelBottom);
      expect(dimensions.listTop).toBeGreaterThanOrEqual(dimensions.panelTop);
      expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
      expect(dimensions.scroll).toBeGreaterThan(dimensions.client);
      await panel.locator("ol").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(
        panel.locator("li").last().getByRole("button", { name: "拒绝", exact: true }),
      ).toBeInViewport();
      for (const button of await panel.locator("li").first().getByRole("button").all()) {
        expect((await button.boundingBox())!.height).toBeLessThanOrEqual(24);
      }
    });
  }
});

test("审批决策发送正确 ID 并完成本轮对话", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByPlaceholder("和 Codex 一起工作")).toBeVisible();
  await page.waitForTimeout(200);

  // 真实的一轮审批请求：mock Codex 请求执行 pnpm test --workspace。
  await page.getByPlaceholder("和 Codex 一起工作").fill("[APPROVAL] pnpm test --workspace");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const panel = page.getByRole("region", { name: "权限审批请求" });
  await expect(
    panel.getByText("Need permission to run cleanup command", { exact: true }),
  ).toBeVisible();

  await panel.getByRole("button", { name: "允许一次" }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByText("approval=accept", { exact: true })).toBeVisible();

  const decisions = (await daemon.commands()).filter(
    (command) => command.cmd === "agent_respond_approval",
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0].args).toMatchObject({ decision: "accept" });
  expect((decisions[0].args as { approvalId: string }).approvalId).toBeTruthy();
});

test("排队任务支持滚动、暂停、编辑、移除和继续发送", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await daemon.setSessionStatus(session.id, "running");
  await page.goto("/");
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await expect(input).toBeVisible();
  for (let i = 1; i <= 10; i++) {
    await input.fill(`排队任务 ${i} ${"任务说明".repeat(20)}`);
    await input.press("Enter");
  }
  const panel = page.getByRole("region", { name: "待发送消息队列" });
  await expect(panel.locator("li")).toHaveCount(10);
  const dimensions = await panel.evaluate((element) => {
    const panel = element.getBoundingClientRect();
    const list = element.querySelector("ol")!;
    const bounds = list.getBoundingClientRect();
    return {
      panelBottom: panel.bottom,
      listBottom: bounds.bottom,
      listTop: bounds.top,
      panelTop: panel.top,
      client: list.clientHeight,
      scroll: list.scrollHeight,
      width: list.clientWidth,
      scrollWidth: list.scrollWidth,
    };
  });
  expect(dimensions.listBottom).toBeLessThanOrEqual(dimensions.panelBottom);
  expect(dimensions.listTop).toBeGreaterThanOrEqual(dimensions.panelTop);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  expect(dimensions.scroll).toBeGreaterThan(dimensions.client);
  await panel.getByRole("button", { name: "暂停队列" }).click();
  await expect(panel).toContainText("队列已暂停");
  await panel.getByRole("button", { name: "编辑排队消息 1", exact: true }).click();
  await page.getByRole("textbox", { name: "编辑排队消息" }).fill("修改后的任务");
  await page.getByRole("button", { name: "保存排队消息" }).click();
  await expect(panel).toContainText("修改后的任务");
  await panel.getByRole("button", { name: "移除排队消息 2", exact: true }).click();
  await expect(panel.locator("li")).toHaveCount(9);
  await panel.locator("ol").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(panel.locator("li").last()).toBeInViewport();
  for (const button of await panel.locator("li").last().getByRole("button").all()) {
    expect((await button.boundingBox())!.height).toBeLessThanOrEqual(24);
  }
  await panel.getByRole("button", { name: "继续队列" }).click();
  await expect(panel.getByRole("button", { name: "暂停队列" })).toBeVisible();
});
