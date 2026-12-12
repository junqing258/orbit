import { expect, test, type DesktopHarness } from "./fixtures";

const INPUT = "和 Codex 一起工作";

async function openSeededSession(
  desktop: DesktopHarness,
  title = "初始研发会话",
) {
  const workspace = await desktop.seedWorkspace("orbit");
  await desktop.seedSession(workspace.id, title);
  await desktop.page.reload();
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
  await expect(desktop.page.getByText(title).first()).toBeVisible();
  return { workspace, page: desktop.page };
}

test("启动 Electron 使用真实 daemon 加载历史会话并完成流式对话", async ({
  desktop,
}) => {
  const { page } = await openSeededSession(desktop);
  await expect(desktop.backendStatus()).resolves.toBe("ready");

  await page.getByPlaceholder(INPUT).fill("[REPLY]Electron 流式回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(
    page.getByText("Electron 流式回复", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel("用户消息").first()).toContainText(
    "Electron 流式回复",
  );

  // The reply is persisted in the daemon's SQLite, not only in page state.
  await page.reload();
  await expect(
    page.getByText("Electron 流式回复", { exact: true }),
  ).toBeVisible();
});

test("审批请求与停止生成在 Electron 中可用", async ({ desktop }) => {
  const { page } = await openSeededSession(desktop);

  await page.getByPlaceholder(INPUT).fill("[APPROVAL] pnpm test:rust");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const panel = page.getByRole("region", { name: "权限审批请求" });
  await expect(
    panel.getByText("Need permission to run cleanup command", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await panel.getByRole("button", { name: "允许一次" }).click();
  await expect(panel).toBeHidden();
  await expect(
    page.getByText("approval=accept", { exact: true }),
  ).toBeVisible();

  await page.getByPlaceholder(INPUT).fill("[SLOW] 检查停止按钮");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const stop = page.getByLabel("停止");
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(stop).toBeHidden({ timeout: 15_000 });
});

test("杀掉受管 daemon 后自动重启并恢复连接，写请求不重放", async ({
  desktop,
}) => {
  const { page } = await openSeededSession(desktop);
  await page.getByPlaceholder(INPUT).fill("[REPLY]重启前的回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();

  await desktop.killDaemon();
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if ((await desktop.backendStatus()) === "ready") break;
    await page.waitForTimeout(250);
  }
  expect(await desktop.backendStatus()).toBe("ready");

  await page.getByPlaceholder(INPUT).fill("[REPLY]重启后的回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("重启后的回复", { exact: true })).toBeVisible({
    timeout: 15_000,
  });

  // Each prompt appears exactly once: the interrupted write was not replayed.
  await expect(page.getByLabel("用户消息")).toHaveCount(2);
  await expect(page.getByLabel("用户消息").first()).toContainText("重启前的回复");
});

test("退出 Electron 后使用同一数据目录再次启动仍能打开会话", async ({
  desktop,
}) => {
  const { page } = await openSeededSession(desktop, "退出前的会话");
  await page.getByPlaceholder(INPUT).fill("[REPLY]退出前的回复");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("退出前的回复", { exact: true })).toBeVisible();

  await desktop.relaunch();
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
  await expect(desktop.page.getByText("退出前的会话").first()).toBeVisible();
  await expect(
    desktop.page.getByText("退出前的回复", { exact: true }),
  ).toBeVisible();

  await desktop.page.getByPlaceholder(INPUT).fill("[REPLY]二次启动后的回复");
  await desktop.page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(
    desktop.page.getByText("二次启动后的回复", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
});

test("第二个 Electron 实例聚焦已有窗口后退出", async ({ desktop }) => {
  await openSeededSession(desktop);
  const second = await desktop.launchSecondInstance();
  expect(second.timedOut).toBe(false);
  expect(second.code).toBe(0);
  // The original instance still owns the window and data directory.
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
});

test("main 崩溃时 daemon 通过 stdin EOF 退出并释放数据目录锁", async ({
  desktop,
}) => {
  await openSeededSession(desktop);
  // Leave an active Codex turn running so shutdown exercises runtime cleanup.
  await desktop.page.getByPlaceholder(INPUT).fill("[SLOW] 崩溃时仍在执行");
  await desktop.page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(desktop.page.getByLabel("停止")).toBeVisible();

  const pid = await desktop.daemonPid();
  expect(pid).not.toBeNull();

  await desktop.crashMain();

  const deadline = Date.now() + 15_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    try {
      process.kill(pid!, 0);
      await desktop.page.waitForTimeout(250).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    } catch {
      alive = false;
    }
  }
  expect(alive).toBe(false);

  // The lock is free: a fresh app can start on the same directories.
  await desktop.launch();
  await desktop.configureCodex();
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
});
