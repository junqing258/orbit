import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { BotChannelView } from "@/lib/ipc/types";
import { useBotStore } from "@/stores/botStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { BotSettingsTab } from "./BotSettingsTab";

function makeWechatChannel(overrides: Partial<BotChannelView> = {}): BotChannelView {
  return {
    id: "wechat-default",
    channelType: "wechat_ilink",
    name: "微信 Bot（iLink）",
    enabled: false,
    hasCredential: false,
    accountId: null,
    ownerPeerId: null,
    defaultWorkspaceId: "ws-1",
    allowedPeers: [],
    settings: {
      baseUrl: "https://ilinkai.weixin.qq.com",
      getUpdatesBuf: "",
      sendAck: true,
      forwardApprovals: true,
      includePreviewLinks: true,
      autoConnect: true,
    },
    status: "unbound",
    lastError: null,
    lastActiveAt: null,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("BotSettingsTab", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Orbit",
          rootPath: "/tmp/orbit",
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 1,
        },
      ],
      activeWorkspaceId: "ws-1",
    });
    useBotStore.setState({
      channels: [makeWechatChannel()],
      bindings: [],
      logsByChannel: {},
      qrLogin: null,
      qrStatus: null,
      loading: false,
      error: null,
    });
  });

  it("requests and displays a WeChat QR code for binding", async () => {
    const startSpy = vi.spyOn(ipc, "botWechatQrStart").mockResolvedValue({
      loginSessionId: "login-1",
      channelId: "wechat-default",
      qrcode: "qrc-123",
      qrcodeUrl: "https://weixin.qq.com/x/demo",
      qrSvg: "<svg xmlns='http://www.w3.org/2000/svg' width='220' height='220'></svg>",
    });

    render(<BotSettingsTab />);
    fireEvent.click(screen.getByRole("button", { name: "微信扫码绑定" }));

    await waitFor(() => expect(startSpy).toHaveBeenCalledOnce());
    const img = await screen.findByAltText("微信 Bot 扫码登录二维码");
    expect(img).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
    expect(screen.getByText("请使用手机微信扫描二维码")).toBeVisible();
  });

  it("saves updated whitelist, workspace, and behavior toggles", async () => {
    const updated = makeWechatChannel({
      hasCredential: true,
      status: "connected",
      enabled: true,
      ownerPeerId: "owner@im.wechat",
      allowedPeers: ["owner@im.wechat", "peer2@im.wechat"],
    });
    useBotStore.setState({
      channels: [
        makeWechatChannel({
          hasCredential: true,
          status: "connected",
          enabled: true,
          ownerPeerId: "owner@im.wechat",
          allowedPeers: ["owner@im.wechat"],
        }),
      ],
    });
    const updateSpy = vi.spyOn(ipc, "botChannelUpdate").mockResolvedValue(updated);

    render(<BotSettingsTab />);
    fireEvent.change(screen.getByLabelText(/允许发消息的微信用户白名单/), {
      target: { value: "owner@im.wechat\npeer2@im.wechat" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: "wechat-default",
          defaultWorkspaceId: "ws-1",
          allowedPeers: ["owner@im.wechat", "peer2@im.wechat"],
        }),
      ),
    );
    expect(await screen.findByText("微信 Bot 配置已保存并生效")).toBeVisible();
  });
});
