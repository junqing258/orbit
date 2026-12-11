import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("首条消息自动命名会话，并同步侧栏、顶部与原生标题更新", async ({ page }) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.getByRole("button", { name: "新建会话" }).click();
  await page.getByPlaceholder("和 Codex 一起工作").fill("审核 docs/ffmpeg-skill整合方案.md");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator("aside").getByText("审核 docs/ffmpeg-skill整合方案.md", { exact: true })).toBeVisible();
  await expect(page.locator("main header h1")).toHaveText("审核 docs/ffmpeg-skill整合方案.md");
  await page.evaluate(() => {
    const api = (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{ cmd: string; args: { input?: { sessionId: string } } }>; emitEvent: (event: string, data: unknown) => void } }).__ORBIT_E2E__;
    const sent = api.getCommandLog().find(command => command.cmd === "agent_send_turn");
    api.emitEvent("session:title_updated", { sessionId: sent?.args.input?.sessionId, title: "FFmpeg 整合方案审核", updatedAt: Date.now() + 1 });
  });
  await expect(page.locator("main header h1")).toHaveText("FFmpeg 整合方案审核");
  await expect(page.locator("aside").getByText("FFmpeg 整合方案审核", { exact: true })).toBeVisible();
});
