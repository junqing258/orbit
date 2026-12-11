import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("消息中的网页和文件引用通过系统打开接口打开，保留当前会话", async ({ page }) => {
  await installOrbitTauriE2E(page, { seedMessageCount: 2 });
  await page.goto("/");
  await expect(page.getByText("历史压测消息 #1 — 用于验证虚拟滚动性能", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const api = (window as unknown as { __ORBIT_E2E__: { emitEvent: (event: string, payload: unknown) => void } }).__ORBIT_E2E__;
    api.emitEvent("agent:item_upsert", {
      id: "seed-msg-2", nativeItemId: "seed-msg-2", sessionId: "sess-initial", taskId: null,
      seq: 2, role: "assistant", msgType: "text", createdAt: Date.now(),
      content: {
        text: "[网页报告](https://example.com/report)\n\n[本地报告](file:///tmp/报告.pdf) · `src/App.tsx:12` · docs/方案.md",
        orbitStatus: "completed",
      },
    });
  });
  await page.getByRole("link", { name: "本地报告", exact: true }).hover();
  await expect(page.getByRole("tooltip")).toContainText("点击打开文件或文件夹");
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toBeHidden();
  for (const name of ["网页报告", "本地报告", "src/App.tsx:12", "docs/方案.md"]) {
    await page.getByRole("link", { name, exact: true }).click();
  }
  const calls = await page.evaluate(() => {
    return (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{ cmd: string; args: unknown }> } }).__ORBIT_E2E__.getCommandLog();
  });
  expect(calls).toContainEqual({ cmd: "plugin:opener|open_url", args: { url: "https://example.com/report", with: undefined } });
  for (const path of ["/tmp/报告.pdf", "src/App.tsx", "docs/方案.md"]) {
    expect(calls).toContainEqual({ cmd: "file_open", args: { path, workspaceId: "ws-orbit" } });
  }
  await expect(page.locator("main header h1")).toHaveText("初始研发会话");
  expect(new URL(page.url()).pathname).toBe("/");

  await page.evaluate(() => {
    const copies: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
    (window as unknown as { __COPIED_TEXTS__: string[] }).__COPIED_TEXTS__ = copies;
  });
  const file = page.getByRole("link", { name: "src/App.tsx:12", exact: true });
  await file.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "复制路径", exact: true })).toBeVisible();
  await expect(page.getByRole("tooltip")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("file-context-menu.png") });
  await page.getByRole("menuitem", { name: "复制路径", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制路径");
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制文件内容", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制文件内容");
  for (const name of ["在 VS Code 中打开", "另存为…"]) {
    await file.click({ button: "right" });
    await page.getByRole("menuitem", { name, exact: true }).click();
  }
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: "打开方式", exact: true }).hover();
  await page.getByRole("menuitem", { name: "选择其他应用…", exact: true }).click();
  await page.getByRole("link", { name: "网页报告", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveCount(2);
  await page.screenshot({ path: test.info().outputPath("web-context-menu.png") });
  await page.getByRole("menuitem", { name: "复制链接", exact: true }).click();
  await expect(page.getByRole("status")).toHaveText("已复制链接");
  expect(await page.evaluate(() => (window as unknown as { __COPIED_TEXTS__: string[] }).__COPIED_TEXTS__)).toEqual([
    "/Users/dev/orbit/src/App.tsx", "示例文件内容", "https://example.com/report",
  ]);

  const message = page.locator(".orbit-markdown").filter({ has: page.getByRole("link", { name: "本地报告", exact: true }) });
  const originalText = await message.textContent();
  await page.evaluate(() => {
    const bridge = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    bridge.invoke = (cmd, args) => cmd === "file_open" ? Promise.reject(new Error("文件不存在")) : invoke(cmd, args);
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
