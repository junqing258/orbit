import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { MessageItem, Session } from "@/lib/ipc/types";
import { useChatStore } from "@/stores/chatStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { useSessionStore } from "@/stores/sessionStore";
import { MessageActions } from "./MessageActions";

const source: Session = {
  id: "source", workspaceId: "ws", nativeSessionId: "native-source", agentType: "codex",
  providerId: "p", model: "model", reasoningEffort: "high", title: "任务", status: "idle",
  isArchived: false, createdAt: 1, updatedAt: 1,
};
const message: MessageItem = {
  id: "native-message", sessionId: source.id, taskId: "task", nativeItemId: "native-message",
  seq: 2, role: "assistant", msgType: "agentMessage", content: { text: "**已完成**" }, createdAt: 2,
};
const fork: Session = { ...source, id: "fork", nativeSessionId: "native-fork", title: "任务 · 分支" };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => {
  useSessionStore.setState({ sessionsByWorkspace: { ws: [source] }, activeSessionId: source.id });
  useChatStore.setState({ errorBanner: null });
  useMessageQueueStore.setState({ dispatching: {} });
});

describe("message actions", () => {
  it("shows only copy on user messages and uses icon-only buttons", () => {
    const { rerender } = render(<MessageActions message={{ ...message, role: "user" }} text="请求" />);
    expect(screen.getByRole("button", { name: "复制消息" }).textContent).toBe("");
    expect(screen.queryByRole("button", { name: "新会话建分支" })).not.toBeInTheDocument();
    rerender(<MessageActions message={message} text="回复" />);
    expect(screen.getByRole("button", { name: "新会话建分支" }).textContent).toBe("");
  });

  it("copies Markdown source and confirms success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    render(<MessageActions message={message} text="**已完成**" />);
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    await screen.findByRole("button", { name: "已复制消息" });
    expect(writeText).toHaveBeenCalledWith("**已完成**");
  });

  it("creates a fork, prevents repeat clicks while pending, and selects the new session", async () => {
    let finish!: (session: Session) => void;
    const request = vi.spyOn(ipc, "sessionFork").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<MessageActions message={message} text="已完成" />);
    fireEvent.click(screen.getByRole("button", { name: "新会话建分支" }));
    expect(screen.getByRole("button", { name: "新会话建分支" })).toBeDisabled();
    expect(request).toHaveBeenCalledWith(source.id, message.id);
    await act(async () => finish(fork));
    expect(useSessionStore.getState().activeSessionId).toBe(fork.id);
    expect(useSessionStore.getState().sessionsByWorkspace.ws).toEqual([fork, source]);
  });

  it("preserves a later selection and keeps the original session on failure", async () => {
    let finish!: (session: Session) => void;
    vi.spyOn(ipc, "sessionFork").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const pending = useSessionStore.getState().forkSession(source.id, message.id);
    useSessionStore.getState().selectSession("another");
    finish(fork);
    await pending;
    expect(useSessionStore.getState().activeSessionId).toBe("another");
    vi.spyOn(ipc, "sessionFork").mockRejectedValue(new Error("fork unavailable"));
    render(<MessageActions message={message} text="已完成" />);
    fireEvent.click(screen.getByRole("button", { name: "新会话建分支" }));
    await waitFor(() => expect(useChatStore.getState().errorBanner).toContain("fork unavailable"));
    expect(useSessionStore.getState().activeSessionId).toBe("another");
  });

  it("disables forks during execution while keeping copy available", () => {
    useMessageQueueStore.setState({ dispatching: { source: { id: "dispatch", prompt: "继续", startedAt: 1 } } });
    render(<MessageActions message={message} text="已完成" />);
    expect(screen.getByRole("button", { name: "新会话建分支" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "复制消息" })).toBeEnabled();
  });
});
