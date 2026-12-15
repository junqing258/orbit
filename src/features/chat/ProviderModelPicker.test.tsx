import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Provider } from "@/lib/ipc/types";
import { ProviderModelPicker } from "./ProviderModelPicker";

const providers: Provider[] = [
  {
    id: "codex-p",
    name: "Codex Relay",
    source: "ccswitch",
    agentType: "codex",
    baseUrl: "https://codex.example/v1",
    credentialRef: null,
    hasCredential: true,
    defaultModel: "gpt-5.3-codex",
    models: [
      { id: "gpt-5.3-codex", displayName: null, reasoningLevels: [] },
      { id: "gpt-5.4", displayName: null, reasoningLevels: [] },
    ],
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
    models: [
      {
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        reasoningLevels: ["low", "medium", "high"],
      },
    ],
    icon: null,
    iconColor: null,
    configVersion: "v2",
    enabled: true,
    updatedAt: 2,
    apiFormat: "anthropic",
  },
];

function setup() {
  const onSelectProvider = vi.fn();
  const onSelectModel = vi.fn();
  render(
    <ProviderModelPicker
      providers={providers}
      defaultProviderId="codex-p"
      modelsByProvider={{}}
      defaultModelPresets={[{ id: "gpt-5.3-codex", displayName: null, reasoningLevels: [] }]}
      isLoadingModels={false}
      model="gpt-5.3-codex"
      effort="medium"
      effortOptions={[
        { value: "low", short: "低", label: "低" },
        { value: "medium", short: "中", label: "中" },
        { value: "high", short: "高", label: "高" },
      ]}
      effortShort="中"
      onSelectProvider={onSelectProvider}
      onSelectModel={onSelectModel}
      onSelectEffort={vi.fn()}
      onRefreshModels={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByTitle(/切换供应商、模型与推理强度/));
  return { onSelectProvider, onSelectModel };
}

describe("ProviderModelPicker format filter", () => {
  it("filters the provider rail and models between Codex and Claude Code", () => {
    const { onSelectProvider } = setup();
    expect(screen.queryByRole("button", { name: "全部" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Codex Relay" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Claude Gateway" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(screen.queryByRole("tab", { name: "Codex Relay" })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Claude Gateway" })).toBeInTheDocument();
    expect(screen.queryByText("gpt-5.4")).not.toBeInTheDocument();
    expect(screen.getByText("claude-sonnet-5-5")).toBeInTheDocument();

    fireEvent.click(screen.getByText("claude-sonnet-5-5"));
    expect(onSelectProvider).toHaveBeenCalledWith("claude-p", "claude-sonnet-5-5");

    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(screen.getByRole("tab", { name: "Codex Relay" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Claude Gateway" })).not.toBeInTheDocument();
    expect(screen.getByText("gpt-5.4")).toBeInTheDocument();
  });

  it("applies the format filter to search results", () => {
    setup();
    const search = screen.getByLabelText("搜索供应商和模型");
    fireEvent.change(search, { target: { value: "gpt" } });
    expect(screen.getByText("gpt-5.4")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(screen.queryByText("gpt-5.4")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "claude-sonnet" } });
    expect(screen.getByText("claude-sonnet-5-5")).toBeInTheDocument();
  });
});
