import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./helpers/fixtures";

interface NativeCall {
  cmd: string;
  args?: Record<string, unknown>;
}

test("消息中的网页和文件引用通过系统打开接口打开，保留当前会话", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  const workspaceRoot = fs.realpathSync(workspace.rootPath);
  fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(workspaceRoot, "docs"), { recursive: true });
  fs.writeFileSync(path.join(workspaceRoot, "src", "App.tsx"), "示例文件内容");
  fs.writeFileSync(path.join(workspaceRoot, "docs", "方案.md"), "方案内容");
  const savedDir = path.join(daemon.rootDir, "saved");
  fs.mkdirSync(savedDir, { recursive: true });
  const savedPath = path.join(savedDir, "方案.md");

  // 浏览器里没有 Tauri 原生插件：安装一个记录调用的最小实现，
  // 业务数据仍然由真实 orbit-daemon 提供。
  await page.addInitScript(
    ({ savedPath }: { savedPath: string }) => {
      const w = window as unknown as Record<string, unknown>;
      w.__NATIVE_CALLS__ = [];
      w.__COPIED_TEXTS__ = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (w.__COPIED_TEXTS__ as string[]).push(text);
          },
        },
      });
      w.__TAURI_INTERNALS__ = {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          (w.__NATIVE_CALLS__ as NativeCall[]).push({ cmd, args });
          if (cmd === "plugin:opener|open_path" && w.__FAIL_OPENER__) {
            throw new Error("文件不存在");
          }
          if (cmd === "plugin:dialog|open") return "/Applications/Fake.app";
          if (cmd === "plugin:dialog|save") return savedPath;
          return null;
        },
        transformCallback: (cb: unknown) => cb,
        unregisterCallback: () => {},
        convertFileSrc: (filePath: string) => filePath,
      };
    },
    { savedPath },
  );

  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.waitForTimeout(200);
  await daemon.emit("agent:item_upsert", {
    id: "seed-msg-2",
    nativeItemId: "seed-msg-2",
    sessionId: session.id,
    taskId: null,
    seq: 1,
    role: "assistant",
    msgType: "text",
    createdAt: Date.now(),
    content: {
      text: `[网页报告](https://example.com/report)\n\n[本地报告](file://${workspaceRoot}/docs/方案.md) · \`src/App.tsx:12\` · docs/方案.md`,
      orbitStatus: "completed",
    },
  });

  await page.getByRole("link", { name: "本地报告", exact: true }).hover();
  await expect(page.getByRole("tooltip")).toContainText("点击打开文件或文件夹");
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toBeHidden();
  for (const name of ["网页报告", "本地报告", "src/App.tsx:12", "docs/方案.md"]) {
    await page.getByRole("link", { name, exact: true }).click();
  }
  await page.waitForTimeout(300);

  const calls = await page.evaluate(() =>
    (window as unknown as { __NATIVE_CALLS__: NativeCall[] }).__NATIVE_CALLS__,
  );
  expect(calls).toContainEqual({
    cmd: "plugin:opener|open_url",
    args: { url: "https://example.com/report", with: undefined },
  });
  for (const relPath of ["docs/方案.md", "src/App.tsx", "docs/方案.md"]) {
    const resolved = path.join(workspaceRoot, relPath);
    expect(calls).toContainEqual({
      cmd: "plugin:opener|open_path",
      args: { path: resolved, with: undefined },
    });
  }
  await expect(page.locator("main header h1")).toHaveText("初始研发会话");
  expect(new URL(page.url()).pathname).toBe("/");

  const file = page.getByRole("link", { name: "src/App.tsx:12", exact: true });
  const resolvedApp = path.join(workspaceRoot, "src/App.tsx");
  await file.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "复制路径", exact: true })).toBeVisible();
  await expect(page.getByRole("tooltip")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("file-context-menu.png") });
  await page.getByRole("menuitem", { name: "复制路径", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制路径");
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制文件内容", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制文件内容");

  // 另存为：前端弹保存对话框，后端 file_copy 真正复制文件。
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "另存为…", exact: true }).click();
  await expect.poll(() => fs.existsSync(savedPath)).toBe(true);
  expect(fs.readFileSync(savedPath, "utf8")).toBe("示例文件内容");

  // 打开方式：选中应用后用该应用打开文件。
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "打开方式", exact: true }).hover();
  await page.getByRole("menuitem", { name: "选择其他应用…", exact: true }).click();
  const afterChoose = await page.evaluate(() =>
    (window as unknown as { __NATIVE_CALLS__: NativeCall[] }).__NATIVE_CALLS__,
  );
  expect(afterChoose).toContainEqual({
    cmd: "plugin:opener|open_path",
    args: { path: resolvedApp, with: "/Applications/Fake.app" },
  });

  await page.getByRole("link", { name: "网页报告", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveCount(2);
  await page.screenshot({ path: test.info().outputPath("web-context-menu.png") });
  await page.getByRole("menuitem", { name: "复制链接", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制链接");
  expect(
    await page.evaluate(
      () => (window as unknown as { __COPIED_TEXTS__: string[] }).__COPIED_TEXTS__,
    ),
  ).toEqual([resolvedApp, "示例文件内容", "https://example.com/report"]);

  const message = page
    .locator(".orbit-markdown")
    .filter({ has: page.getByRole("link", { name: "本地报告", exact: true }) });
  const originalText = await message.textContent();
  await page.evaluate(() => {
    (window as unknown as { __FAIL_OPENER__: boolean }).__FAIL_OPENER__ = true;
  });
  await page.getByRole("link", { name: "本地报告", exact: true }).click();
  await expect(page.getByRole("tooltip")).toContainText("打开失败：文件不存在");
  expect(await message.textContent()).toBe(originalText);
  await expect(message.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  await page.clock.install();
  await page.getByRole("link", { name: "本地报告", exact: true }).click();
  await expect(page.getByRole("tooltip")).toContainText("文件不存在");
  await page.clock.fastForward(4000);
  await expect(page.getByRole("tooltip")).toBeHidden();
});
