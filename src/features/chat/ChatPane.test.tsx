import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { DEFAULT_APP_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useMessageQueueStore } from "@/stores/messageQueueStore";
import { ChatPane } from "./ChatPane";
import { estimateTimelineRowHeight } from "./ChatTimeline";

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
      tokenUsageBySession: {},
      errorBanner: null,
    });
    useSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      loaded: true,
    });
    useUiStore.setState({
      theme: "system",
      rightPanelOpen: false,
      rightPanelTab: "diff",
      settingsOpen: false,
    });
  });

  it("sends without a selected project and creates a general chat session", async () => {
    const session = { ...useSessionStore.getState().sessionsByWorkspace["ws-1"][0], id: "general-session", workspaceId: "general-workspace" };
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null });
    useSessionStore.setState({ sessionsByWorkspace: {}, activeSessionId: null });
    const createSpy = vi.spyOn(ipc, "sessionCreate").mockResolvedValue(session);
    vi.spyOn(ipc, "workspaceList").mockResolvedValue([{ id: "general-workspace", name: "通用聊天", rootPath: "/tmp/general-chat", createdAt: 1, updatedAt: 1, lastOpenedAt: 1 }]);
    const sendSpy = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({ taskId: "general-task", runtimeId: "general-runtime", userMessage: { id: "general-message", sessionId: "general-session", taskId: "general-task", nativeItemId: null, seq: 1, role: "user", msgType: "text", content: { text: "你好" }, createdAt: 1 } });
    render(<ChatPane />);
    fireEvent.change(screen.getByPlaceholderText("和 Codex 一起工作"), { target: { value: "你好" } });
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: null })));
    await waitFor(() => expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "general-session", prompt: "你好" })));
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("general-workspace");
  });

  it("sends ordinary text directly to the session without a classifier and acknowledges Enter immediately", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    let resolveSend!: (value: Awaited<ReturnType<typeof ipc.agentSendTurn>>) => void;
    const send = vi.spyOn(ipc, "agentSendTurn").mockReturnValue(new Promise(resolve => { resolveSend = resolve; }));
    render(<ChatPane />);
    const input = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(input, { target: { value: "直接在当前会话处理" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("");
    expect(screen.getByLabelText("用户消息")).toHaveTextContent("直接在当前会话处理");
    expect(send).toHaveBeenCalledOnce();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { value: "下一条草稿" } });
    await act(async () => resolveSend({ taskId: "task-direct", runtimeId: "runtime", userMessage: { id: "direct-user", sessionId: "sess-1", taskId: "task-direct", nativeItemId: null, seq: 1, role: "user", msgType: "text", content: { text: "直接在当前会话处理" }, createdAt: Date.now() } }));
    expect(input).toHaveValue("下一条草稿");
    expect(screen.getAllByLabelText("用户消息")).toHaveLength(1);
  });

  it("passes a natural-language management request to the same session model", async () => {
    const query = "用内置工具获取，项目有几个会话";
    const send = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({ taskId: "tool-task", runtimeId: "runtime", userMessage: { id: "tool-user", sessionId: "sess-1", taskId: "tool-task", nativeItemId: null, seq: 1, role: "user", msgType: "text", content: { text: query }, createdAt: Date.now() } });
    render(<ChatPane />);
    fireEvent.change(screen.getByPlaceholderText("和 Codex 一起工作"), { target: { value: query } });
    fireEvent.keyDown(screen.getByPlaceholderText("和 Codex 一起工作"), { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess-1", prompt: query })));
    expect(send).toHaveBeenCalledOnce();
    expect("agentControl" in ipc).toBe(false);
  });

  it("uses a session model updated by an internal tool on the next turn", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({ taskId: "new-model", runtimeId: "runtime", userMessage: { id: "model-user", sessionId: "sess-1", taskId: "new-model", nativeItemId: null, seq: 1, role: "user", msgType: "text", content: { text: "继续写代码" }, createdAt: Date.now() } });
    render(<ChatPane />);
    act(() => useSessionStore.setState(state => ({ sessionsByWorkspace: { ...state.sessionsByWorkspace, "ws-1": state.sessionsByWorkspace["ws-1"].map(s => ({ ...s, model: "gpt-5.4" })) } })));
    fireEvent.change(screen.getByPlaceholderText("和 Codex 一起工作"), { target: { value: "继续写代码" } });
    fireEvent.keyDown(screen.getByPlaceholderText("和 Codex 一起工作"), { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.4", prompt: "继续写代码" })));
  });

  it("interrupts a running task from an explicit natural phrase without another model call", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn");
    const interrupt = vi.spyOn(ipc, "agentInterruptTurn").mockResolvedValue({ outcome: "requested", taskId: "running" });
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<ChatPane />);
    const input = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(input, { target: { value: "停止当前任务" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(interrupt).toHaveBeenCalledWith("sess-1"));
    expect(send).not.toHaveBeenCalled();
    expect(input).toHaveValue("");
    expect(useMessageQueueStore.getState().queues["sess-1"]).toBeUndefined();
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

  it("renders approval panel fixed above the composer (outside message scroller) and dispatches decision", async () => {
    const respondSpy = vi
      .spyOn(ipc, "agentRespondApproval")
      .mockResolvedValue(undefined);

    useChatStore.getState().addApproval({
      approvalId: "ap-42",
      runtimeId: "rt-1",
      sessionId: "sess-1",
      taskId: "t-1",
      kind: "item/commandExecution/requestApproval",
      summary: "pnpm test --workspace",
      detail: {},
    });

    const { container } = render(<ChatPane />);

    const approvalRegion = screen.getByRole("region", { name: "权限审批请求" });
    const textarea = screen.getByPlaceholderText("和 Codex 一起工作");
    const scroller = container.querySelector("main .overflow-y-auto");
    expect(scroller).not.toBeNull();
    expect(scroller!.contains(approvalRegion)).toBe(false);
    expect(
      approvalRegion.compareDocumentPosition(textarea) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(approvalRegion).toHaveTextContent(/权限审批请求/);
    expect(screen.getByText("pnpm test --workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /允许一次/ }));

    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith("rt-1", "ap-42", "accept");
    });
    expect(
      screen.queryByRole("region", { name: "权限审批请求" }),
    ).not.toBeInTheDocument();
  });

  it("renders multiple pending approvals as an ordered list above the composer", async () => {
    const respondSpy = vi
      .spyOn(ipc, "agentRespondApproval")
      .mockResolvedValue(undefined);

    useChatStore.getState().addApproval({
      approvalId: "ap-1",
      runtimeId: "rt-1",
      sessionId: "sess-1",
      taskId: "t-1",
      kind: "item/fileChange/requestApproval",
      summary: "edit src/App.tsx",
      detail: {},
    });
    useChatStore.getState().addApproval({
      approvalId: "ap-2",
      runtimeId: "rt-1",
      sessionId: "sess-1",
      taskId: "t-1",
      kind: "item/commandExecution/requestApproval",
      summary: "pnpm test",
      detail: {},
    });

    render(<ChatPane />);

    const approvalRegion = screen.getByRole("region", { name: "权限审批请求" });
    expect(approvalRegion).toHaveTextContent("权限审批请求 · 2");
    const items = approvalRegion.querySelectorAll("ol > li");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("edit src/App.tsx");
    expect(items[1]).toHaveTextContent("pnpm test");

    // Respond to the second approval first and verify only the first remains
    const acceptButtons = screen.getAllByRole("button", { name: /允许一次/ });
    fireEvent.click(acceptButtons[1]);

    await waitFor(() => {
      expect(respondSpy).toHaveBeenCalledWith("rt-1", "ap-2", "accept");
    });
    expect(approvalRegion.querySelectorAll("ol > li")).toHaveLength(1);
    expect(approvalRegion).toHaveTextContent("edit src/App.tsx");
    expect(approvalRegion).not.toHaveTextContent("pnpm test");
  });

  it("restores the send button when stopping reports that the backend task is already gone", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockRejectedValue("当前会话没有正在运行的任务");
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<ChatPane />);
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "停止" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
    expect(screen.queryByText("执行中")).not.toBeInTheDocument();
    expect(screen.queryByText("当前会话没有正在运行的任务")).not.toBeInTheDocument();
  });

  it("shows an unavailable selected provider instead of labelling it as the default environment", () => {
    useSessionStore.setState({ activeSessionId: null });
    useProviderStore.setState({ defaultProviderId: "deleted-provider" });
    render(<ChatPane />);
    expect(screen.getByTitle(/切换供应商、模型与推理强度/)).toHaveTextContent("供应商不可用");
  });

  it("keeps a session's own provider and model when the default provider differs", async () => {
    useSessionStore.setState((state) => ({
      sessionsByWorkspace: {
        ...state.sessionsByWorkspace,
        "ws-1": (state.sessionsByWorkspace["ws-1"] ?? []).map((session) =>
          session.id === "sess-1"
            ? {
                ...session,
                providerId: "ccswitch:p2",
                model: "deepseek-flash",
              }
            : session,
        ),
      },
    }));

    render(<ChatPane />);

    const pickerTrigger = screen.getByTitle(/切换供应商、模型与推理强度/);
    expect(pickerTrigger).toHaveTextContent("DeepSeek V4 Flash");
    expect(pickerTrigger.getAttribute("title")).toContain("DeepSeek");
    expect(pickerTrigger).not.toHaveTextContent("gpt-5.3-codex");

    const send = vi.spyOn(ipc, "agentSendTurn").mockReturnValue(
      new Promise(() => {}),
    );
    fireEvent.change(screen.getByPlaceholderText("和 Codex 一起工作"), {
      target: { value: "继续" },
    });
    fireEvent.keyDown(screen.getByPlaceholderText("和 Codex 一起工作"), {
      key: "Enter",
    });
    await waitFor(() => expect(send).toHaveBeenCalled());
    expect(send.mock.calls[0][0]).toMatchObject({
      providerId: "ccswitch:p2",
      model: "deepseek-flash",
    });
  });

  it("switches provider, model, and reasoning effort via unified split picker", async () => {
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

    const pickerTrigger = screen.getByTitle(/切换供应商、模型与推理强度/);
    expect(pickerTrigger).toHaveTextContent("gpt-5.3-codex");

    // Open unified picker and switch provider in left rail to DeepSeek
    fireEvent.click(pickerTrigger);
    fireEvent.click(screen.getByRole("tab", { name: "DeepSeek" }));

    await waitFor(() => {
      expect(pickerTrigger).toHaveTextContent("DeepSeek V4 Flash");
    });

    // Verify DeepSeek's model catalog is shown in right pane instead of hardcoded OpenAI presets
    expect(screen.getByText("deepseek-v4-pro")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek V4 Pro")).toBeInTheDocument();
    expect(screen.queryByText("gpt-5.3-codex")).not.toBeInTheDocument();

    // Select DeepSeek V4 Pro and adjust reasoning effort slider to High
    fireEvent.click(screen.getByText("deepseek-v4-pro"));
    fireEvent.click(screen.getByRole("radio", { name: /推理强度：高/ }));

    expect(pickerTrigger).toHaveTextContent("DeepSeek V4 Pro");
    expect(pickerTrigger).toHaveTextContent("高");
  });

  it("supports adding/removing file attachments, configuring approval policy, and showing context usage ring", async () => {
    const sendSpy = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({
      taskId: "t-att",
      runtimeId: "rt-1",
      userMessage: {
        id: "m-att",
        sessionId: "sess-1",
        taskId: "t-att",
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: {
          text: "检查这个文件",
          attachments: [
            { path: "notes.md", name: "notes.md", kind: "file" },
          ],
        },
        createdAt: Date.now(),
      },
    });

    useChatStore.getState().updateTokenUsage({
      sessionId: "sess-1",
      taskId: "t-0",
      usedTokens: 50_000,
      contextWindow: 200_000,
      inputTokens: 42_000,
      cachedInputTokens: 12_000,
      outputTokens: 8_000,
      reasoningOutputTokens: 2_000,
      totalTokens: 50_000,
    });

    render(<ChatPane />);

    // Context usage ring reflects 25% (50K / 200K) and opens breakdown popover
    const ringBtn = screen.getByRole("button", { name: "上下文容量：25%" });
    fireEvent.click(ringBtn);
    expect(screen.getByText("50.0K / 200K tokens")).toBeInTheDocument();
    expect(screen.getByText("42.0K")).toBeInTheDocument();

    // Approval policy picker updates settings store and passes approvalPolicy on send
    fireEvent.click(screen.getByRole("button", { name: /审批权限设置/ }));
    fireEvent.click(screen.getByRole("radio", { name: /严格审批/ }));
    expect(useSettingsStore.getState().settings.approvalPolicy).toBe("untrusted");

    // Add two file attachments via file input and remove one
    const fileInput = screen.getByLabelText("选择文件附件") as HTMLInputElement;
    const f1 = new File(["hello"], "notes.md", { type: "text/markdown" });
    const f2 = new File(["img"], "shot.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [f1, f2] } });

    const chipBar = screen.getByLabelText("已选文件附件");
    expect(chipBar).toHaveTextContent("notes.md");
    expect(chipBar).toHaveTextContent("shot.png");

    fireEvent.click(screen.getByRole("button", { name: "移除附件 shot.png" }));
    expect(chipBar).not.toHaveTextContent("shot.png");

    // Send prompt + remaining attachment
    fireEvent.change(screen.getByPlaceholderText("和 Codex 一起工作"), {
      target: { value: "检查这个文件" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          prompt: "检查这个文件",
          approvalPolicy: "untrusted",
          attachments: [
            { path: "notes.md", name: "notes.md", kind: "file" },
          ],
        }),
      );
    });
  });

  it("offers a queue while running and lets users edit or remove messages before dispatch", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn");
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<ChatPane />);
    const input = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(input, { target: { value: "继续检查测试" } });
    fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    expect(send).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("region", { name: "待发送消息队列" })).toHaveTextContent("继续检查测试"));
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

  it("debounces scroll offset persistence during rapid scrolling and flushes on settle", () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
      const saveSpy = vi.spyOn(useSessionStore.getState(), "saveScrollOffset");

      const { container, unmount } = render(<ChatPane />);
      const scroller = container.querySelector("main .overflow-y-auto") as HTMLElement;
      expect(scroller).not.toBeNull();
      Object.defineProperty(scroller, "scrollHeight", {
        value: 5000,
        configurable: true,
      });

      for (let offset = 100; offset <= 500; offset += 100) {
        scroller.scrollTop = offset;
        fireEvent.scroll(scroller);
      }

      // Should not spam store writes synchronously on every scroll frame
      expect(saveSpy).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(160);
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledWith("sess-1", 500);

      // Pending scroll offset flushes immediately on unmount
      scroller.scrollTop = 720;
      fireEvent.scroll(scroller);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      unmount();
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect(saveSpy).toHaveBeenLastCalledWith("sess-1", 720);
    } finally {
      vi.useRealTimers();
    }
  });

  it("generates a contextual suggestion and fills it with Tab without sending", async () => {
    const suggest = vi.spyOn(ipc, "sessionSuggestNextStep").mockResolvedValue("为分支菜单增加键盘操作");
    const send = vi.spyOn(ipc, "agentSendTurn");
    useChatStore.setState({
      ids: ["suggest-user", "suggest-answer"],
      entities: {
        "suggest-user": { id: "suggest-user", sessionId: "sess-1", taskId: null, nativeItemId: null,
          seq: 1, role: "user", msgType: "text", content: { text: "增加分支右键菜单" }, createdAt: 1 },
        "suggest-answer": { id: "suggest-answer", sessionId: "sess-1", taskId: null, nativeItemId: null,
          seq: 2, role: "assistant", msgType: "agentMessage", content: { text: "已支持复制分支名" }, createdAt: 2 },
      },
    });
    render(<ChatPane />);
    const input = await screen.findByPlaceholderText("为分支菜单增加键盘操作");
    expect(input).toHaveValue("");
    expect(screen.getByText("Tab")).toBeInTheDocument();
    expect(screen.queryByText("下一步")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "关闭下一步建议" })).not.toBeInTheDocument();
    expect(suggest).toHaveBeenCalledWith("sess-1", [
      { role: "user", text: "增加分支右键菜单" },
      { role: "assistant", text: "已支持复制分支名" },
    ]);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input).toHaveValue("为分支菜单增加键盘操作");
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByText("下一步")).not.toBeInTheDocument();
  });

  it("estimates larger initial heights for long code-heavy assistant rows than short user rows", () => {
    const shortUser = estimateTimelineRowHeight({
      kind: "user",
      id: "u-1",
      message: {
        id: "u-1",
        sessionId: "sess-1",
        taskId: null,
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: { text: "你好" },
        createdAt: 1,
      },
    });
    const longAssistant = estimateTimelineRowHeight({
      kind: "assistant",
      id: "u-1:reply",
      messages: [
        {
          id: "a-1",
          sessionId: "sess-1",
          taskId: null,
          nativeItemId: null,
          seq: 2,
          role: "assistant",
          msgType: "agentMessage",
          content: {
            text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") +
              "\n```ts\nconst x = 1;\n```",
          },
          createdAt: 2,
        },
      ],
    });
    expect(longAssistant).toBeGreaterThan(shortUser * 4);
  });

  it("opens slash command menu, executes local commands (/diff, /effort, /model), and expands custom prompts", async () => {
    vi.spyOn(ipc, "slashCommandsList").mockResolvedValue([
      {
        name: "git-commit",
        description: "生成提交信息",
        argumentHint: "optional context",
        kind: "prompt",
        source: "user_prompt",
        path: "/home/.codex/prompts/git-commit.md",
        body: "Generate commit message for: $ARGUMENTS",
      },
    ]);
    const sendSpy = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({
      taskId: "t-slash",
      runtimeId: "rt-1",
      userMessage: {
        id: "m-slash",
        sessionId: "sess-1",
        taskId: "t-slash",
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: { text: "Generate commit message for: fix slash" },
        createdAt: Date.now(),
      },
    });

    render(<ChatPane />);
    const textarea = screen.getByPlaceholderText("和 Codex 一起工作");

    // 1. Typing `/` opens Slash command menu and `/diff` opens the right diff panel
    fireEvent.change(textarea, {
      target: { value: "/di", selectionStart: 3 },
    });
    const menu = screen.getByRole("listbox", { name: "Slash 命令菜单" });
    expect(menu).toHaveTextContent("/diff");

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightPanelTab).toBe("diff");
    expect(textarea).toHaveValue("");
    expect(sendSpy).not.toHaveBeenCalled();

    // 2. Selecting `/effort` transitions into argument picker; choosing `high` updates reasoning effort
    fireEvent.change(textarea, {
      target: { value: "/eff", selectionStart: 4 },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea).toHaveValue("/effort ");
    const argMenu = screen.getByRole("listbox", { name: "命令参数选项" });
    expect(argMenu).toHaveTextContent("high");

    fireEvent.change(textarea, {
      target: { value: "/effort high", selectionStart: 12 },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByTitle(/切换供应商、模型与推理强度/)).toHaveTextContent("高");
    expect(textarea).toHaveValue("");

    // 3. Running custom prompt command `/git-commit fix slash` expands $ARGUMENTS and dispatches turn
    await waitFor(() => {
      expect(ipc.slashCommandsList).toHaveBeenCalled();
    });
    fireEvent.change(textarea, {
      target: { value: "/git-commit fix slash", selectionStart: 21 },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          prompt: "Generate commit message for: fix slash",
        }),
      );
    });
  });

  it("supports @ file & skill mentions with keyboard navigation and attaches them on send", async () => {
    vi.spyOn(ipc, "slashCommandsList").mockResolvedValue([
      {
        name: "code-audit",
        description: "安全审计技能",
        argumentHint: null,
        kind: "skill",
        source: "project_skill",
        path: "/tmp/orbit/.codex/skills/code-audit/SKILL.md",
        body: null,
      },
    ]);
    vi.spyOn(ipc, "workspaceSearchFiles").mockResolvedValue([
      {
        relPath: "src/App.tsx",
        fullPath: "/tmp/orbit/src/App.tsx",
        name: "App.tsx",
        kind: "file",
      },
      {
        relPath: "src/features/chat/ChatPane.tsx",
        fullPath: "/tmp/orbit/src/features/chat/ChatPane.tsx",
        name: "ChatPane.tsx",
        kind: "file",
      },
    ]);
    const sendSpy = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue({
      taskId: "t-at",
      runtimeId: "rt-1",
      userMessage: {
        id: "m-at",
        sessionId: "sess-1",
        taskId: "t-at",
        nativeItemId: null,
        seq: 1,
        role: "user",
        msgType: "text",
        content: { text: "请检查 @src/features/chat/ChatPane.tsx 和 @code-audit" },
        createdAt: Date.now(),
      },
    });

    render(<ChatPane />);
    const textarea = screen.getByPlaceholderText("和 Codex 一起工作");

    // Type `@` after text to trigger file search
    fireEvent.change(textarea, {
      target: { value: "请检查 @", selectionStart: 5 },
    });

    const mentionMenu = await screen.findByRole("listbox", {
      name: "@ 引用菜单",
    });
    await waitFor(() => {
      expect(mentionMenu).toHaveTextContent("ChatPane.tsx");
      expect(mentionMenu).toHaveTextContent("@code-audit");
    });

    // Navigate down to second item (ChatPane.tsx) and select with Enter
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(textarea).toHaveValue("请检查 @src/features/chat/ChatPane.tsx ");
    const chipBar = screen.getByLabelText("已选文件附件");
    expect(chipBar).toHaveTextContent("src/features/chat/ChatPane.tsx");

    // Also click the `@` toolbar button to insert another mention and pick the Skill
    fireEvent.click(screen.getByRole("button", { name: "引用文件或 Skill" }));
    const skillOption = await screen.findByRole("option", {
      name: /@code-audit/,
    });
    fireEvent.click(skillOption);
    expect(chipBar).toHaveTextContent("code-audit");

    // Send turn and verify both file mention and skill attachment are passed
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-1",
          attachments: [
            {
              path: "/tmp/orbit/src/features/chat/ChatPane.tsx",
              name: "src/features/chat/ChatPane.tsx",
              kind: "file",
            },
            {
              path: "/tmp/orbit/.codex/skills/code-audit/SKILL.md",
              name: "code-audit",
              kind: "skill",
            },
          ],
        }),
      );
    });
  });

  it("dismisses slash/mention menu on Escape and ignores menu Enter during IME composition", async () => {
    vi.spyOn(ipc, "workspaceSearchFiles").mockResolvedValue([
      {
        relPath: "README.md",
        fullPath: "/tmp/orbit/README.md",
        name: "README.md",
        kind: "file",
      },
    ]);

    render(<ChatPane />);
    const textarea = screen.getByPlaceholderText("和 Codex 一起工作");

    fireEvent.change(textarea, { target: { value: "/diff", selectionStart: 5 } });
    expect(
      screen.getByRole("listbox", { name: "Slash 命令菜单" }),
    ).toBeInTheDocument();

    // IME Enter must NOT execute command
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(useUiStore.getState().rightPanelOpen).toBe(false);
    fireEvent.compositionEnd(textarea);

    // Escape closes the menu without clearing draft
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(
      screen.queryByRole("listbox", { name: "Slash 命令菜单" }),
    ).not.toBeInTheDocument();
    expect(textarea).toHaveValue("/diff");
  });

  it("warns about performance degradation when switching models mid-session and supports restoring or starting a new session", async () => {
    vi.spyOn(ipc, "providerSetDefault").mockResolvedValue({
      codexPath: null,
      defaultProviderId: "ccswitch:p1",
      defaultModel: "gpt-5.3-codex",
      defaultReasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      theme: "system",
    });
    const createSessionSpy = vi
      .spyOn(ipc, "sessionCreate")
      .mockResolvedValue({
        id: "sess-fresh",
        workspaceId: "ws-1",
        nativeSessionId: null,
        agentType: "codex",
        providerId: "ccswitch:p1",
        model: "gpt-5.4",
        reasoningEffort: "medium",
        title: "新会话",
        status: "idle",
        isArchived: false,
        createdAt: 2,
        updatedAt: 2,
      });

    // Seed an ongoing conversation message in sess-1
    useChatStore.setState({
      activeSessionId: "sess-1",
      ids: ["m-existing-1"],
      entities: {
        "m-existing-1": {
          id: "m-existing-1",
          sessionId: "sess-1",
          taskId: "t-0",
          nativeItemId: null,
          seq: 1,
          role: "user",
          msgType: "text",
          content: { text: "先分析当前架构" },
          createdAt: Date.now(),
        },
      },
    });

    render(<ChatPane />);

    // Initially no warning before switching model
    expect(
      screen.queryByRole("alert", { name: "会话中切换模型性能提醒" }),
    ).not.toBeInTheDocument();

    // Open the model picker and select a different model
    const pickerTrigger = screen.getByTitle(/切换供应商、模型与推理强度/);
    fireEvent.click(pickerTrigger);

    // Selecting a different model triggers the performance degradation alert banner
    fireEvent.click(screen.getByText("gpt-5.4"));
    const warningBanner = screen.getByRole("alert", {
      name: "会话中切换模型性能提醒",
    });
    expect(warningBanner).toHaveTextContent("gpt-5.3-codex → gpt-5.4");
    expect(warningBanner).toHaveTextContent(/性能下降/);

    // Clicking "恢复原模型" restores gpt-5.3-codex and dismisses the warning
    fireEvent.click(screen.getByRole("button", { name: "恢复原模型" }));
    expect(pickerTrigger).toHaveTextContent("gpt-5.3-codex");
    expect(
      screen.queryByRole("alert", { name: "会话中切换模型性能提醒" }),
    ).not.toBeInTheDocument();

    // Switching model via `/model gpt-5.4` also shows the warning
    const textarea = screen.getByPlaceholderText("和 Codex 一起工作");
    fireEvent.change(textarea, {
      target: { value: "/model gpt-5.4", selectionStart: 14 },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(
      screen.getByRole("alert", { name: "会话中切换模型性能提醒" }),
    ).toHaveTextContent("gpt-5.3-codex → gpt-5.4");

    // Clicking "新建会话" creates a fresh session with the newly chosen model and clears the alert
    fireEvent.click(screen.getByRole("button", { name: "新建会话" }));
    await waitFor(() => {
      expect(createSessionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: "ws-1",
          model: "gpt-5.4",
        }),
      );
    });
    expect(
      screen.queryByRole("alert", { name: "会话中切换模型性能提醒" }),
    ).not.toBeInTheDocument();
  });

  it("enforces a minimum two-CJK-character width on user chat bubbles and centers short text-only messages", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);

    useChatStore.setState({
      activeSessionId: "sess-1",
      ids: ["m-short", "m-with-att"],
      entities: {
        "m-short": {
          id: "m-short",
          sessionId: "sess-1",
          taskId: "t-1",
          nativeItemId: null,
          seq: 1,
          role: "user",
          msgType: "text",
          content: { text: "1" },
          createdAt: Date.now(),
        },
        "m-with-att": {
          id: "m-with-att",
          sessionId: "sess-1",
          taskId: "t-2",
          nativeItemId: null,
          seq: 2,
          role: "user",
          msgType: "text",
          content: {
            text: "好",
            attachments: [{ path: "/tmp/orbit/src/App.tsx", name: "App.tsx", kind: "file" }],
          },
          createdAt: Date.now(),
        },
      },
    });

    render(<ChatPane />);

    const rows = screen.getAllByLabelText("用户消息");
    expect(rows).toHaveLength(2);

    const shortBubble = rows[0].querySelector(".bg-surface-bubble");
    const shortMarkdown = rows[0].querySelector(".orbit-markdown");
    expect(shortBubble).toHaveClass("min-w-[calc(2ic+2rem)]", "text-[14px]");
    expect(shortMarkdown).toHaveClass("mx-auto", "w-fit", "max-w-full");

    const attBubble = rows[1].querySelector(".bg-surface-bubble");
    const attMarkdown = rows[1].querySelector(".orbit-markdown");
    expect(attBubble).toHaveClass("min-w-[calc(2ic+2rem)]", "text-[14px]");
    expect(attMarkdown).not.toHaveClass("mx-auto");
  });
});
