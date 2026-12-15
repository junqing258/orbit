import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useProviderStore } from "@/stores/providerStore";
import { useUiStore } from "@/stores/uiStore";
import { SettingsDialog } from "./SettingsDialog";

describe("CC Switch provider management", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useUiStore.setState({ settingsOpen: true, settingsTab: "providers" });
    useProviderStore.setState({
      providers: [],
      defaultProviderId: null,
      ccswitchStatus: null,
      refreshing: false,
    });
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
});
