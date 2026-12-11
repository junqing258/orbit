import { expect, test } from "./helpers/fixtures";

test("只重启 orbit-daemon 时窗口保留页面状态并自动恢复事件流", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("[REPLY]重启前的回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();

  // 不刷新页面，只重启后端。
  await daemon.restart();

  // 已经渲染的消息保持可见，页面没有重新加载。
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();
  await expect(page.getByLabel("用户消息").first()).toContainText("重启前的回复");

  // 重连后继续对话：新的回复会通过 WebSocket 事件或断线恢复补齐。
  await input.fill("[REPLY]重启后的回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("重启后的回复", { exact: true })).toBeVisible({
    timeout: 15_000,
  });

  // 刷新后两条消息都已落库（真实后端，而不是页面内存）。
  await page.reload();
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();
  await expect(page.getByText("重启后的回复", { exact: true })).toBeVisible();
});
