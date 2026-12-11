import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { useSessionStore } from "@/stores/sessionStore";
import { MessageQueue } from "./MessageQueue";

describe("MessageQueue visibility", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useChatStore.setState({
      activeSessionId: "s1",
      ids: [],
      entities: {},
      errorBanner: null,
    });
    useMessageQueueStore.setState({
      queues: {},
      paused: {},
      dispatching: {},
      activeTurns: {},
      timings: {},
      messageRowKeys: {},
      handledTerminals: {},
    });
    useMessageQueueStore.setState({ immediateSends: {} });
    useSessionStore.setState({
      sessionsByWorkspace: {
        ws: [
          {
            id: "s1",
            workspaceId: "ws",
            nativeSessionId: null,
            agentType: "codex",
            providerId: null,
            model: null,
            reasoningEffort: null,
            title: "test",
            status: "idle",
            isArchived: false,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      },
    });
  });

  it("hides the directly dispatched message while showing subsequent messages that must wait", async () => {
    let finish!: (
      result: Awaited<ReturnType<typeof ipc.agentSendTurn>>,
    ) => void;
    vi.spyOn(ipc, "agentSendTurn").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<MessageQueue sessionId="s1" />);
    const settings = {
      providerId: null,
      model: "model",
      reasoningEffort: "medium",
    };
    act(() => {
      useMessageQueueStore
        .getState()
        .enqueue("s1", { prompt: "直接发送", ...settings });
    });
    expect(
      screen.queryByRole("region", { name: "待发送消息队列" }),
    ).not.toBeInTheDocument();

    act(() => {
      useMessageQueueStore
        .getState()
        .enqueue("s1", { prompt: "等待上一条完成", ...settings });
    });
    const queue = screen.getByRole("region", { name: "待发送消息队列" });
    expect(queue).toHaveTextContent("待发送 · 1");
    expect(queue).toHaveTextContent("等待上一条完成");
    expect(queue).not.toHaveTextContent("直接发送");
    await act(async () => {
      finish({
        taskId: "t1",
        runtimeId: "rt",
        userMessage: {
          id: "u1",
          sessionId: "s1",
          taskId: "t1",
          nativeItemId: null,
          seq: 1,
          role: "user",
          msgType: "text",
          content: { text: "直接发送" },
          createdAt: 1,
        },
      });
    });
    expect(queue).toHaveTextContent("等待上一条完成");
  });

  it("shows a retained message for retry when direct dispatch fails", async () => {
    vi.spyOn(ipc, "agentSendTurn").mockRejectedValue(new Error("offline"));
    render(<MessageQueue sessionId="s1" />);
    await act(async () => {
      useMessageQueueStore
        .getState()
        .enqueue("s1", {
          prompt: "发送失败后保留",
          providerId: null,
          model: "model",
          reasoningEffort: "medium",
        });
    });
    expect(
      screen.getByRole("region", { name: "待发送消息队列" }),
    ).toHaveTextContent("发送失败后保留");
    expect(screen.getByRole("button", { name: "继续队列" })).toBeVisible();
  });

  it("offers immediate send for an individual queued message", async () => {
    const interrupt = vi
      .spyOn(ipc, "agentInterruptTurn")
      .mockResolvedValue(undefined);
    useSessionStore.getState().updateSessionStatus("s1", "running");
    useMessageQueueStore
      .getState()
      .enqueue("s1", {
        prompt: "先执行这一条",
        providerId: null,
        model: "model",
        reasoningEffort: "medium",
      });
    render(<MessageQueue sessionId="s1" />);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "立即发送排队消息 1" }),
      );
    });
    expect(interrupt).toHaveBeenCalledWith("s1");
    expect(
      screen.getByRole("button", { name: "立即发送排队消息 1" }),
    ).toBeDisabled();
    expect(screen.getByText("先执行这一条")).toBeVisible();
  });
});
