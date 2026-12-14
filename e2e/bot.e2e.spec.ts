import http from "node:http";
import { expect, test } from "./helpers/fixtures";

test("零项目可从 Bot 工作区创建会话并对话", async ({ page, daemon }) => {
  await page.goto("/");
  await page.locator("aside").getByRole("button", { name: /^Bot/ }).click();
  const input = page.getByPlaceholder(/输入任务指令|和 Codex 一起工作/);
  await input.fill("[REPLY]bot workspace ready");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("bot workspace ready", { exact: true })).toBeVisible();
  const sessions = await daemon.rpc<Array<{ ownerKind: string; workspaceId: string | null }>>("session_list", { workspaceId: "__bot__" });
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({ ownerKind: "bot", workspaceId: null });
  expect(await daemon.rpc<unknown[]>("workspace_list")).toHaveLength(0);
  await input.fill("/new");
  await input.press("Enter");
  await expect.poll(async () => (await daemon.rpc<unknown[]>("session_list", { workspaceId: "__bot__" })).length).toBe(2);
  await expect(page.locator("aside").getByRole("button", { name: /bot workspace ready/i })).toHaveCount(0);
});

test("微信 Bot 设置页支持扫码绑定、实时状态同步与配置保存", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");

  // 本地 iLink 替身：只提供二维码和扫码状态，避免访问真实微信接口。
  const server = http.createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url?.startsWith("/ilink/bot/get_bot_qrcode")) {
      response.end(
        JSON.stringify({
          qrcode: "mock-qr",
          qrcode_img_content: "https://weixin.qq.com/x/mock",
        }),
      );
      return;
    }
    if (request.url?.startsWith("/ilink/bot/get_qrcode_status")) {
      // 轮询只返回“已扫码”，不会触发 Keychain 写入。
      response.end(JSON.stringify({ status: "scaned" }));
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await daemon.rpc("bot_channel_list");
    await daemon.rpc("bot_channel_update", {
      input: {
        channelId: "wechat-default",
        settings: {
          baseUrl,
          getUpdatesBuf: "",
          sendAck: true,
          forwardApprovals: true,
          includePreviewLinks: true,
          syncDesktopTurns: true,
          notifyOtherSessions: false,
          autoConnect: true,
        },
      },
    });

    await page.goto("/");
    await expect(page.getByText("初始研发会话").first()).toBeVisible();

    // Channel configuration remains available from the toolbar settings shortcut.
    await page.getByRole("button", { name: "微信 Bot 设置" }).click();
    await expect(
      page.getByText("微信远程 Bot（官方 iLink 扫码直连）"),
    ).toBeVisible();
    await expect(page.getByText("未绑定")).toBeVisible();

    // Trigger QR login and verify rendered SVG image against the local iLink stand-in.
    await page.getByRole("button", { name: "微信扫码绑定" }).click();
    const qrImg = page.getByAltText("微信 Bot 扫码登录二维码");
    await expect(qrImg).toBeVisible();

    // The real poll loop reports "scaned" every 2s; wait for the scanned message.
    await expect(
      page.getByText("已扫码，请在手机微信上点击确认登录"),
    ).toBeVisible({ timeout: 10_000 });

    // Simulate the confirmed/connected state (binding credentials are out of E2E scope).
    await daemon.emit("bot:qr_status_changed", {
      loginSessionId: "qr-mock-1",
      channelId: "wechat-default",
      phase: "confirmed",
      message: "微信 Bot 绑定成功",
    });
    await daemon.emit("bot:status_changed", {
      channelId: "wechat-default",
      status: "connected",
      lastError: null,
      lastActiveAt: Date.now(),
    });

    await expect(qrImg).toBeHidden();

    // Update whitelist and save config.
    await page
      .getByLabel(/允许发消息的微信用户白名单/)
      .fill("owner@im.wechat\nbackup@im.wechat");
    await page.getByRole("button", { name: "保存配置" }).click();
    await expect(page.getByText("微信 Bot 配置已保存并生效")).toBeVisible();

    const updateCalls = (await daemon.commands()).filter(
      (command) => command.cmd === "bot_channel_update",
    );
    const updateCall = updateCalls.at(-1);
    expect(updateCall).toBeDefined();
    expect(
      (updateCall?.args as { input?: { allowedPeers?: string[] } } | undefined)?.input
        ?.allowedPeers,
    ).toEqual(["owner@im.wechat", "backup@im.wechat"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
