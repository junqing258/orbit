import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { ChatPane } from "./ChatPane";

describe("ChatPane integration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useMessageQueueStore.setState({ queues: {}, paused: {}, dispatching: {}, activeTurns: {}, timings: {}, messageRowKeys: {}, handledTerminals: {}, immediateSends: {} });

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
          models: [
            { id: "gpt-5.3-codex", displayName: null, reasoningLevels: [] },
            { id: "gpt-5.4", displayName: null, reasoningLevels: [] },
          ],
          configVersion: "v1",
          enabled: true,
          updatedAt: 1,
        },
        {
          id: "ccswitch:p2",
          name: "DeepSeek",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://api.deepseek.com",
          credentialRef: "ccswitch:readonly:p2",
          hasCredential: true,
          defaultModel: "deepseek-flash",
          models: [
            {
              id: "deepseek-flash",
              displayName: "DeepSeek V4 Flash",
              reasoningLevels: ["low", "medium", "high"],
            },
            {
              id: "deepseek-v4-pro",
              displayName: "DeepSeek V4 Pro",
              reasoningLevels: ["medium", "high", "max"],
            },
          ],
          configVersion: "v2",
          enabled: true,
          updatedAt: 2,
        },
      ],
      defaultProviderId: "ccswitch:p1",
      ccswitchStatus: null,
      refreshing: false,
      modelsByProvider: {},
      fetchedModelKeys: {},
      loadingModelsKey: null,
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
    const textarea = screen.getByPlaceholderText(/和 Codex 一起工作/i);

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

  it("restores the send button when stopping reports that the backend task is already gone", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockRejectedValue("当前会话没有正在运行的任务");
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<ChatPane />);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
    expect(screen.getByText("就绪")).toBeVisible();
    expect(screen.queryByText("当前会话没有正在运行的任务")).not.toBeInTheDocument();
  });

  it("shows an unavailable selected provider instead of labelling it as the default environment", () => {
    useProviderStore.setState({ defaultProviderId: "deleted-provider" });
    render(<ChatPane />);
    expect(screen.getByTitle(/切换供应商/)).toHaveTextContent("供应商不可用");
  });

  it("updates active model and model list when switching provider", async () => {
    vi.spyOn(ipc, "providerSetDefault").mockResolvedValue({
      codexPath: null,
      defaultProviderId: "ccswitch:p2",
      defaultModel: "gpt-5.3-codex",
      defaultReasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      theme: "system",
    });

    render(<ChatPane />);

    expect(screen.getByText("gpt-5.3-codex")).toBeInTheDocument();

    // Open provider popover and switch to DeepSeek
    fireEvent.click(screen.getByTitle(/切换供应商/));
    fireEvent.click(screen.getByText("DeepSeek"));

    await waitFor(() => {
      expect(screen.getByText("deepseek-flash")).toBeInTheDocument();
    });

    // Open model popover and verify DeepSeek's model catalog is shown instead of hardcoded OpenAI presets
    fireEvent.click(screen.getByTitle(/切换模型与推理强度/));
    expect(screen.getByText("DeepSeek V4 Flash")).toBeInTheDocument();
    expect(screen.getByText("deepseek-v4-pro")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek V4 Pro")).toBeInTheDocument();
    expect(screen.queryByText("gpt-5.3-codex")).not.toBeInTheDocument();
  });

  it("offers a queue while running and lets users edit or remove messages before dispatch", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn");
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<ChatPane />);
    const input = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(input, { target: { value: "继续检查测试" } });
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "待发送消息队列" })).toHaveTextContent("继续检查测试");
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息 1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息" }), { target: { value: "只检查单测" } });
    fireEvent.click(screen.getByRole("button", { name: "保存排队消息" }));
    expect(screen.getByText("只检查单测")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "移除排队消息 1" }));
    expect(screen.queryByRole("region", { name: "待发送消息队列" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止" })).toBeVisible();
  });

  it("renders the user message before the thinking indicator immediately while agent_send_turn is pending", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    let resolveSend!: (
      value: Awaited<ReturnType<typeof ipc.agentSendTurn>>,
    ) => void;
    vi.spyOn(ipc, "agentSendTurn").mockReturnValue(
      new Promise((resolve) => {
        resolveSend = resolve;
      }),
    );

    render(<ChatPane />);
    const input = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(input, { target: { value: "先显示用户提问" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    // Before agentSendTurn resolves, both user message and thinking indicator are rendered in order
    const userBubble = await screen.findByLabelText("用户消息");
    const assistantTurn = screen.getByLabelText("助手消息");
    expect(userBubble).toHaveTextContent("先显示用户提问");
    expect(assistantTurn).toHaveTextContent(/思考中/);
    expect(
      userBubble.compareDocumentPosition(assistantTurn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Expand thinking details before RPC resolves to verify no remount after resolution
    const thinkingToggle = screen.getByRole("button", { name: /思考中/ });
    fireEvent.click(thinkingToggle);
    expect(thinkingToggle).toHaveAttribute("aria-expanded", "true");

    resolveSend({
      taskId: "t-1",
      runtimeId: "rt-1",
      userMessage: {
        id: "db-u-1",
        sessionId: "sess-1",
        taskId: "t-1",
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: { text: "先显示用户提问" },
        createdAt: Date.now(),
      },
    });

    await waitFor(() => {
      expect(useChatStore.getState().entities["db-u-1"]).toBeDefined();
    });
    expect(screen.getAllByLabelText("用户消息")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /思考中/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });
});
