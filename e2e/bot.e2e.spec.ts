import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("微信 Bot 设置页支持扫码绑定、实时状态同步与配置保存", async ({ page }) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  // Open Settings directly on the WeChat Bot tab via the left sidebar Bot entry
  await page.locator("aside").getByRole("button", { name: /^Bot/ }).click();
  await expect(
    page.getByText("微信远程 Bot（官方 iLink 扫码直连）"),
  ).toBeVisible();
  await expect(page.getByText("未绑定")).toBeVisible();

  // Trigger QR login and verify rendered SVG image
  await page.getByRole("button", { name: "微信扫码绑定" }).click();
  const qrImg = page.getByAltText("微信 Bot 扫码登录二维码");
  await expect(qrImg).toBeVisible();

  // Simulate mobile scan -> confirmation -> connected runtime state from backend
  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    api.emitEvent("bot:qr_status_changed", {
      loginSessionId: "qr-mock-1",
      channelId: "wechat-default",
      phase: "scanned",
      message: "已扫码，请在手机微信上点击确认登录",
    });
  });
  await expect(
    page.getByText("已扫码，请在手机微信上点击确认登录"),
  ).toBeVisible();

  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    api.emitEvent("bot:qr_status_changed", {
      loginSessionId: "qr-mock-1",
      channelId: "wechat-default",
      phase: "confirmed",
      message: "微信 Bot 绑定成功",
    });
    api.emitEvent("bot:status_changed", {
      channelId: "wechat-default",
      status: "connected",
      lastError: null,
      lastActiveAt: Date.now(),
    });
  });

  await expect(qrImg).toBeHidden();

  // Update whitelist and save config
  await page
    .getByLabel(/允许发消息的微信用户白名单/)
    .fill("owner@im.wechat\nbackup@im.wechat");
  await page.getByRole("button", { name: "保存配置" }).click();
  await expect(page.getByText("微信 Bot 配置已保存并生效")).toBeVisible();

  const commands = await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: {
          getCommandLog: () => Array<{
            cmd: string;
            args?: Record<string, unknown>;
          }>;
        };
      }
    ).__ORBIT_E2E__;
    return api.getCommandLog();
  });
  const updateCall = commands.find((c) => c.cmd === "bot_channel_update");
  expect(updateCall).toBeDefined();
});
