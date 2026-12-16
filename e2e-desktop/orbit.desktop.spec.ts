import fs from "node:fs";
import path from "node:path";
import type { MessageItem } from "../src/lib/ipc/types";
import { expect, test, type DesktopHarness } from "./fixtures";

const INPUT = "和 Orbit 一起工作";

test("Bot 工作区通过 Electron IPC 展示产物并支持新建会话", async ({ desktop }) => {
  const root = path.join(desktop.dataDir, "bot-workspace");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "report.txt"), "report");
  await desktop.page.locator("aside").getByRole("button", { name: /^Bot/ }).click();
  await expect(desktop.page.getByRole("button", { name: /report\.txt/ })).toBeVisible();
  await desktop.page.getByPlaceholder(INPUT).fill("[REPLY]Bot 会话已就绪");
  await desktop.page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(desktop.page.getByText("Bot 会话已就绪", { exact: true })).toBeVisible();
});

async function openSeededSession(
  desktop: DesktopHarness,
  title = "初始研发会话",
) {
  const workspace = await desktop.seedWorkspace("orbit");
  const session = await desktop.seedSession(workspace.id, title);
  await desktop.page.reload();
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
  await expect(desktop.page.getByText(title).first()).toBeVisible();
  return { workspace, session, page: desktop.page };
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

test("会话消息复制按钮写入系统剪贴板", async ({ desktop }) => {
  const { page } = await openSeededSession(desktop);
  await page.getByPlaceholder(INPUT).fill("[REPLY]复制消息验证");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(
    page.getByText("复制消息验证", { exact: true }).last(),
  ).toBeVisible({ timeout: 15_000 });

  await desktop.app.evaluate(({ clipboard }) => clipboard.writeText(""));
  await page.getByRole("button", { name: "复制消息" }).last().click();
  await expect(page.getByRole("button", { name: "已复制消息" })).toBeVisible();
  await expect
    .poll(() => desktop.app.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("复制消息验证");
});

test("审批请求与停止生成在 Electron 中可用", async ({ desktop }) => {
  const { page } = await openSeededSession(desktop);

  await page.getByPlaceholder(INPUT).fill("[APPROVAL] pnpm test --workspace");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const panel = page.getByRole("region", { name: "权限审批请求" });
  await expect(
    panel.getByText("执行命令：touch /orbit-e2e-approval/ok", { exact: true }),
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

  const previousPid = await desktop.daemonPid();
  await desktop.killDaemon();
  await expect(page.getByText("重启前的回复", { exact: true })).toBeVisible();

  const deadline = Date.now() + 20_000;
  let restarted = false;
  while (Date.now() < deadline) {
    const pid = await desktop.daemonPid();
    if (pid !== null && pid !== previousPid && (await desktop.backendStatus()) === "ready") {
      restarted = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  expect(restarted).toBe(true);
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
  // Leave an active kernel turn running so shutdown exercises runtime cleanup.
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
  await expect(desktop.page.getByPlaceholder(INPUT)).toBeVisible();
});


test("附件选择经原生对话框返回完整路径并传给真实 daemon", async ({
  desktop,
}) => {
  const { session, page } = await openSeededSession(desktop);
  const first = path.join(desktop.rootDir, "附件 文件.txt");
  const second = path.join(desktop.rootDir, "-leading-dash.md");
  fs.writeFileSync(first, "first");
  fs.writeFileSync(second, "second");
  const chips = page.getByLabel("已选文件附件");

  // Cancel: no attachments are added.
  await desktop.setDialogResults({ files: [] });
  await page.getByRole("button", { name: "添加文件附件" }).click();
  await expect(chips).toBeHidden();

  // Multi-select keeps the complete paths for files with spaces and dashes.
  await desktop.setDialogResults({ files: [first, second] });
  await page.getByRole("button", { name: "添加文件附件" }).click();
  await expect(chips.getByText("附件 文件.txt", { exact: true })).toBeVisible();
  await expect(chips.getByText("-leading-dash.md", { exact: true })).toBeVisible();

  // Keep one attachment, send a real turn, and inspect the persisted message.
  await page.getByLabel("移除附件 -leading-dash.md").click();
  await expect(chips.getByText("-leading-dash.md")).toBeHidden();
  await page.getByPlaceholder(INPUT).fill("查看附件");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("查看附件", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Hello from mock LLM!", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });

  let attachments: Array<{ path: string }> = [];
  await expect
    .poll(async () => {
      const messages = await desktop.rpc<MessageItem[]>(
        "session_get_messages",
        { sessionId: session.id, limit: 100 },
      );
      const user = messages.find(
        (message) =>
          message.role === "user" && message.content.text === "查看附件",
      );
      attachments = (user?.content.attachments ?? []) as Array<{ path: string }>;
      return attachments.length;
    }, { timeout: 15_000 })
    .toBe(1);
  expect(attachments[0].path).toBe(first);
});
