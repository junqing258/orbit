import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { ChatPane } from "./ChatPane";

describe("ChatPane integration", () => {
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
      loading: false,
    });

    useSessionStore.setState({
      sessionsByWorkspace: {
        "ws-1": [
          {
            id: "sess-1",
            workspaceId: "ws-1",
            nativeSessionId: "thread-1",
            agentType: "codex",
            providerId: "ccswitch:p1",
            model: "gpt-5.3-codex",
            reasoningEffort: "medium",
            title: "测试会话",
            status: "idle",
            isArchived: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
      activeSessionId: "sess-1",
      scrollOffsets: {},
    });

    useProviderStore.setState({
      providers: [
        {
          id: "ccswitch:p1",
          name: "OpenRouter",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://openrouter.ai/api/v1",
          credentialRef: "ccswitch:readonly:p1",
          hasCredential: true,
          defaultModel: "gpt-5.3-codex",
          configVersion: "v1",
          enabled: true,
          updatedAt: 1,
        },
      ],
      defaultProviderId: "ccswitch:p1",
      ccswitchStatus: null,
      refreshing: false,
    });

    useChatStore.setState({
      activeSessionId: "sess-1",
      ids: [],
      entities: {},
      pendingApprovals: [],
      errorBanner: null,
    });
  });

  it("prevents Enter from sending while Chinese IME composition is active", async () => {
    const sendSpy = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({
      taskId: "t-1",
      runtimeId: "rt-1",
      userMessage: {
        id: "m-1",
        sessionId: "sess-1",
        taskId: "t-1",
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: { text: "你好世界" },
        createdAt: Date.now(),
      },
    });

    render(<ChatPane />);
    const textarea = screen.getByPlaceholderText(/输入任务指令/i);

    fireEvent.change(textarea, { target: { value: "你好世界" } });

    // Start Chinese IME composition and press Enter to confirm candidate -> MUST NOT send
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    expect(sendSpy).not.toHaveBeenCalled();

    // End composition and press Enter -> MUST send
    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-1",
        prompt: "你好世界",
        providerId: "ccswitch:p1",
      }),
    );
  });

  it("renders inline approval card and dispatches approval decision", async () => {
    const respondSpy = vi
      .spyOn(ipc, "agentRespondApproval")
      .mockResolvedValue(undefined);

    useChatStore.getState().addApproval({
      approvalId: "ap-42",
      runtimeId: "rt-1",
      sessionId: "sess-1",
      taskId: "t-1",
      kind: "item/commandExecution/requestApproval",
      summary: "cargo test --workspace",
      detail: {},
    });

    render(<ChatPane />);

    expect(screen.getByText(/权限审批请求/)).toBeInTheDocument();
    expect(screen.getByText("cargo test --workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /允许一次/ }));

    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith("rt-1", "ap-42", "accept");
    });
    expect(screen.queryByText(/权限审批请求/)).not.toBeInTheDocument();
  });
});
