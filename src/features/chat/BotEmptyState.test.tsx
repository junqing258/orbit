import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBotStore } from "@/stores/botStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { BotEmptyState } from "./BotEmptyState";
import { ChatTimeline } from "./ChatTimeline";

describe("BotEmptyState", () => {
  beforeEach(() => {
    useBotStore.setState({ channels: [], bindings: [], error: null });
    useUiStore.setState({ settingsOpen: false, settingsTab: "providers" });
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
  });

  it("renders mascot, greeting, starter prompts, and opens bot settings on status pill click", () => {
    const onPickPrompt = vi.fn();
    render(<BotEmptyState onPickPrompt={onPickPrompt} />);

    expect(screen.getByAltText("Orbit Bot")).toBeInTheDocument();
    expect(screen.getByText("嗨，我是 Orbit Bot")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /绑定微信远程 Bot/ }));
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().settingsTab).toBe("bot");

    fireEvent.click(screen.getByRole("button", { name: "梳理今天的工作待办" }));
    expect(onPickPrompt).toHaveBeenCalledWith("梳理今天的工作待办");
  });

  it("shows connected pill when WeChat Bot channel is connected", () => {
    useBotStore.setState({
      channels: [
        {
          id: "ch-1",
          channelType: "wechat_ilink",
          name: "微信 Bot",
          enabled: true,
          hasCredential: true,
          status: "connected",
          accountId: "acc-1",
          ownerPeerId: null,
          defaultWorkspaceId: null,
          allowedPeers: [],
          lastError: null,
          lastActiveAt: null,
          settings: {
            baseUrl: "https://ilinkai.weixin.qq.com",
            getUpdatesBuf: "",
            sendAck: true,
            forwardApprovals: true,
            includePreviewLinks: true,
            autoConnect: true,
          },
          updatedAt: 1,
        },
      ],
    });

    render(<BotEmptyState />);
    expect(screen.getByText("微信 Bot 已连接")).toBeInTheDocument();
  });

  it("renders BotEmptyState in ChatTimeline only when activeWorkspaceId is __bot__", () => {
    useWorkspaceStore.setState({ activeWorkspaceId: "__bot__" });
    const { rerender } = render(
      <ChatTimeline
        activeSessionId={null}
        timeline={[]}
        isBusy={false}
        timings={{}}
        composerHeight={120}
      />,
    );
    expect(screen.getByAltText("Orbit Bot")).toBeInTheDocument();

    act(() => {
      useWorkspaceStore.setState({
        workspaces: [
          {
            id: "ws-1",
            name: "orbit",
            rootPath: "/tmp/orbit",
            createdAt: 1,
            updatedAt: 1,
            lastOpenedAt: 1,
          },
        ],
        activeWorkspaceId: "ws-1",
      });
    });
    rerender(
      <ChatTimeline
        activeSessionId={null}
        timeline={[]}
        isBusy={false}
        timings={{}}
        composerHeight={120}
      />,
    );
    expect(screen.queryByAltText("Orbit Bot")).not.toBeInTheDocument();
    expect(screen.getByText(/你想让我们在 orbit 中构建什么？/)).toBeInTheDocument();
  });
});
