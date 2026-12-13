import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { Provider } from "@/lib/ipc/types";
import { useProviderStore } from "./providerStore";

const sampleProvider: Provider = {
  id: "ccswitch:p1",
  name: "OpenRouter",
  source: "ccswitch",
  agentType: "codex",
  baseUrl: "https://openrouter.ai/api/v1",
  credentialRef: "ccswitch:readonly:p1",
  hasCredential: true,
  defaultModel: "gpt-5.3-codex",
  configVersion: "v111111",
  enabled: true,
  updatedAt: 1000,
};

describe("providerStore", () => {
  beforeEach(() => {
    useProviderStore.setState({
      providers: [],
      defaultProviderId: null,
      ccswitchStatus: {
        installed: false,
        configDir: null,
        sourceFormat: null,
        providerCount: 0,
        lastError: null,
      },
      refreshing: false,
    });
  });

  it("updates providers and CC Switch detection state on hot-reload event", () => {
    useProviderStore.getState().applyRefreshed([sampleProvider], true);

    const state = useProviderStore.getState();
    expect(state.providers).toHaveLength(1);
    expect(state.providers[0].configVersion).toBe("v111111");
    expect(state.ccswitchStatus?.installed).toBe(true);
  });

  it("updates the default provider from a CC Switch refresh event", () => {
    useProviderStore.setState({ defaultProviderId: "ccswitch:stale" });

    useProviderStore
      .getState()
      .applyRefreshed([sampleProvider], true, "ccswitch:p1");

    expect(useProviderStore.getState().defaultProviderId).toBe("ccswitch:p1");
  });

  it("switches default provider via IPC without requiring app restart", async () => {
    const spy = vi.spyOn(ipc, "providerSetDefault").mockResolvedValue({
      codexPath: null,
      defaultProviderId: "ccswitch:p1",
      defaultModel: "gpt-5.3-codex",
      defaultReasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      theme: "dark",
    });

    await useProviderStore.getState().setDefaultProvider("ccswitch:p1");

    expect(spy).toHaveBeenCalledWith("ccswitch:p1");
    expect(useProviderStore.getState().defaultProviderId).toBe("ccswitch:p1");
    spy.mockRestore();
  });
});
