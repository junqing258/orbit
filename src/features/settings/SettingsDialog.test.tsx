import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { DEFAULT_APP_SETTINGS } from "@/stores/settingsStore";
import { useProviderStore } from "@/stores/providerStore";
import { useUiStore } from "@/stores/uiStore";
import { installDaemonRuntime, uninstallDaemonRuntime } from "@/test/mockDaemon";
import { SettingsDialog } from "./SettingsDialog";

describe("CC Switch provider management", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    uninstallDaemonRuntime();
    useUiStore.setState({ settingsOpen: true, settingsTab: "providers" });
    useProviderStore.setState({
      providers: [],
      defaultProviderId: null,
      ccswitchStatus: null,
      refreshing: false,
    });
  });

  afterEach(() => {
    uninstallDaemonRuntime();
  });

  it("opens CC Switch from settings to manage providers", async () => {
    const open = vi.spyOn(ipc, "ccswitchOpen").mockResolvedValue();
    render(<SettingsDialog />);
    fireEvent.click(screen.getByRole("button", { name: "打开 CC Switch" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(screen.queryByText("新增自定义供应商")).not.toBeInTheDocument();
    expect(screen.getByText(/请在 CC Switch 中添加供应商/)).toBeVisible();
  });

  it("filters providers between Codex and Claude Code formats", () => {
    useProviderStore.setState({
      defaultProviderId: "codex-p",
      providers: [
        {
          id: "codex-p",
          name: "Codex Relay",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://codex.example/v1",
          credentialRef: null,
          hasCredential: true,
          defaultModel: "gpt-5.3-codex",
          models: [],
          icon: null,
          iconColor: null,
          configVersion: "v1",
          enabled: true,
          updatedAt: 1,
          apiFormat: "openai-responses",
        },
        {
          id: "claude-p",
          name: "Claude Gateway",
          source: "ccswitch",
          agentType: "claude_code",
          baseUrl: "https://api.anthropic.com",
          credentialRef: null,
          hasCredential: true,
          defaultModel: "claude-sonnet-5-5",
          models: [],
          icon: null,
          iconColor: null,
          configVersion: "v2",
          enabled: true,
          updatedAt: 2,
          apiFormat: "anthropic",
        },
      ],
    });
    render(<SettingsDialog />);
    expect(screen.queryByRole("button", { name: "全部" })).not.toBeInTheDocument();
    expect(screen.getByText("Codex Relay")).toBeVisible();
    expect(screen.queryByText("Claude Gateway")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(screen.queryByText("Codex Relay")).not.toBeInTheDocument();
    expect(screen.getByText("Claude Gateway")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(screen.getByText("Codex Relay")).toBeVisible();
    expect(screen.queryByText("Claude Gateway")).not.toBeInTheDocument();
  });

  it("saves the web search API key from kernel settings", async () => {
    useUiStore.setState({ settingsOpen: true, settingsTab: "engine" });
    const setKey = vi.spyOn(ipc, "webSearchSetKey").mockResolvedValue({
      provider: "tavily",
      hasKey: true,
      enabled: false,
      source: "stored",
    });
    render(<SettingsDialog />);
    fireEvent.change(screen.getByLabelText("Tavily API Key"), {
      target: { value: "tvly-abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存 Key" }));
    await waitFor(() =>
      expect(setKey).toHaveBeenCalledWith("tvly-abc", "tavily"),
    );
  });

  it("shows launch failures and allows retrying", async () => {
    const open = vi.spyOn(ipc, "ccswitchOpen")
      .mockRejectedValueOnce("无法打开 CC Switch，请确认已安装")
      .mockResolvedValueOnce();
    render(<SettingsDialog />);
    const button = screen.getByRole("button", { name: "打开 CC Switch" });
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法打开 CC Switch，请确认已安装");
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("manages prompt presets, edits built-in modules, updates live preview, and persists changes", async () => {
    installDaemonRuntime();
    useUiStore.setState({ settingsOpen: true, settingsTab: "prompts" });

    vi.spyOn(ipc, "settingsGet").mockResolvedValue({
      ...DEFAULT_APP_SETTINGS,
      kernel: { ...(DEFAULT_APP_SETTINGS.kernel ?? {}) },
    });
    vi.spyOn(ipc, "promptDefaultsGet").mockResolvedValue({
      systemPrompt: "Default Orbit system prompt.",
      progressPrompt: "Default progress prompt.",
      botPolicies: {
        standard: "Default standard policy.",
        botCoordinator: "Default coordinator policy.",
        taskSession: "Default task session policy.",
        reportOnly: "Default report-only policy.",
      },
      sessionToolHeader: "Session={{sessionId}} Workspace={{workspaceId}}",
      sessionToolFooter: "Footer safety guardrails.",
      staticPreviewInstructions: "[Static Preview Active]",
    });
    vi.spyOn(ipc, "kernelCapabilities").mockResolvedValue({
      supported: true,
      platform: "darwin",
      reason: null,
      sandbox: {
        osIsolation: true,
        networkIsolation: true,
        detail: "macOS sandbox-exec",
      },
      bash: true,
      toolEngine: true,
    });
    vi.spyOn(ipc, "webSearchStatus").mockResolvedValue({
      provider: "tavily",
      hasKey: false,
      enabled: false,
      source: null,
    });
    vi.spyOn(ipc, "providerList").mockResolvedValue({
      providers: [],
      defaultProviderId: null,
      ccswitchStatus: {
        installed: false,
        configDir: null,
        sourceFormat: null,
        providerCount: 0,
        lastError: null,
      },
    });
    vi.spyOn(ipc, "staticServerStatus").mockResolvedValue({
      enabled: false,
      running: false,
      bindLan: true,
      bindAddress: null,
      port: 18420,
      advertisedHost: "127.0.0.1",
      baseUrl: null,
      lanAvailable: false,
      candidates: [],
      rootDir: "/tmp/static",
      autoInjectPrompt: true,
      lastError: null,
    });
    vi.spyOn(ipc, "staticSiteList").mockResolvedValue([]);
    const saveSettings = vi
      .spyOn(ipc, "settingsUpdate")
      .mockImplementation(async (next) => next);

    render(<SettingsDialog />);

    const baseInput = await screen.findByLabelText("基础系统提示词");
    await waitFor(() => expect(baseInput).not.toBeDisabled());

    // Live preview initially shows built-in defaults
    const preview = screen.getByTestId("system-prompt-preview");
    expect(preview).toHaveTextContent("Default Orbit system prompt.");
    expect(preview).toHaveTextContent("[Static Preview Active]");
    expect(preview).toHaveTextContent("Default standard policy.");

    // Create a new preset and rename it
    fireEvent.click(screen.getByRole("button", { name: "新建预设" }));
    const nameInput = screen.getByLabelText("预设名称");
    fireEvent.change(nameInput, { target: { value: "严谨审查模式" } });

    // Edit base prompt and custom instructions
    fireEvent.click(screen.getByRole("button", { name: "载入默认文案编辑" }));
    expect(screen.getByLabelText("基础系统提示词")).toHaveValue(
      "Default Orbit system prompt.",
    );
    fireEvent.change(screen.getByLabelText("基础系统提示词"), {
      target: { value: "Preset Review Base Prompt" },
    });
    fireEvent.change(screen.getByLabelText("自定义附加指令"), {
      target: { value: "请始终使用中文并指出风险" },
    });

    // Switch to progress tab and customize progress prompt
    fireEvent.click(screen.getByRole("tab", { name: /进度汇报/ }));
    fireEvent.change(screen.getByLabelText("进度汇报提示词文案"), {
      target: { value: "每步仅一句中文汇报" },
    });

    // Switch to Bot collaboration policy tab and customize botCoordinator
    fireEvent.click(screen.getByRole("tab", { name: /Bot 协作策略/ }));
    fireEvent.click(screen.getByRole("button", { name: "Bot 主会话" }));
    fireEvent.change(screen.getByLabelText("Bot 协作策略文案"), {
      target: { value: "自定义 Bot 主会话派发策略" },
    });

    // Live preview updates immediately with all customized modules
    expect(preview).toHaveTextContent("Preset Review Base Prompt");
    expect(preview).toHaveTextContent("请始终使用中文并指出风险");
    expect(preview).toHaveTextContent("自定义 Bot 主会话派发策略");
    expect(preview).toHaveTextContent("每步仅一句中文汇报");

    // Activate preset and save
    fireEvent.click(screen.getByRole("button", { name: "启用此配置" }));
    fireEvent.click(screen.getByRole("button", { name: "保存提示词配置" }));

    await waitFor(() => expect(saveSettings).toHaveBeenCalledOnce());
    const savedArg = saveSettings.mock.calls[0][0];
    const savedPreset = savedArg.kernel?.prompts?.presets?.[0];
    expect(savedPreset?.name).toBe("严谨审查模式");
    expect(savedArg.kernel?.prompts?.activePresetId).toBe(savedPreset?.id);
    expect(savedPreset?.systemPrompt).toBe("Preset Review Base Prompt");
    expect(savedPreset?.customInstructions).toBe("请始终使用中文并指出风险");
    expect(savedPreset?.progressPrompt).toBe("每步仅一句中文汇报");
    expect(savedPreset?.botPolicies?.botCoordinator).toBe("自定义 Bot 主会话派发策略");

    expect(await screen.findByRole("status")).toHaveTextContent(
      "提示词配置已保存，将在下一轮对话立即生效",
    );

    // Deleting active preset falls back to built-in default
    fireEvent.click(screen.getByRole("button", { name: "删除预设 严谨审查模式" }));
    expect(preview).toHaveTextContent("Default Orbit system prompt.");
  });
});
