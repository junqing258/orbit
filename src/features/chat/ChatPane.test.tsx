import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "@/stores/chatStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { DEFAULT_APP_SETTINGS, useSettingsStore } from "@/stores/settingsStore";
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
      summary: "cargo test --workspace",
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
    expect(screen.getByText("cargo test --workspace")).toBeInTheDocument();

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
    expect(screen.getByText("就绪")).toBeVisible();
    expect(screen.queryByText("当前会话没有正在运行的任务")).not.toBeInTheDocument();
  });

  it("shows an unavailable selected provider instead of labelling it as the default environment", () => {
    useProviderStore.setState({ defaultProviderId: "deleted-provider" });
    render(<ChatPane />);
    expect(screen.getByTitle(/切换供应商、模型与推理强度/)).toHaveTextContent("供应商不可用");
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
});
