import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type { AppSettings, StaticServerSettings } from "@/lib/ipc/types";

export const DEFAULT_STATIC_SERVER_SETTINGS: StaticServerSettings = {
  enabled: true,
  bindLan: true,
  port: 18420,
  rootDir: null,
  hostOverride: null,
  autoInjectPrompt: true,
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
  defaultProviderId: null,
  defaultModel: "gpt-5.3-codex",
  defaultReasoningEffort: "medium",
  approvalPolicy: "on-request",
  sandboxMode: "workspace-write",
  theme: "system",
  staticServer: { ...DEFAULT_STATIC_SERVER_SETTINGS },
  kernel: {
    autoCompact: false,
    compactThresholdTokens: null,
    keepRecentTokens: 20000,
    shellEnvironmentPolicy: null,
    networkAccess: false,
    progressUpdates: true,
    systemPrompt: null,
    customInstructions: null,
    progressPrompt: null,
    prompts: {
      activePresetId: null,
      presets: [],
      botPolicies: {
        standard: null,
        botCoordinator: null,
        taskSession: null,
        reportOnly: null,
      },
    },
    streamIdleTimeoutMs: 300000,
    webSearch: {
      enabled: false,
      provider: "tavily",
      maxResults: 5,
      timeoutMs: 15000,
      endpoint: null,
    },
  },
};

interface SettingsState {
  settings: AppSettings;
  loaded: boolean;
  loadSettings: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  setSettings: (settings: AppSettings) => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: { ...DEFAULT_APP_SETTINGS },
  loaded: false,

  loadSettings: async () => {
    if (!hasDaemonRuntime()) {
      set({ loaded: true });
      return;
    }
    try {
      const loaded = await ipc.settingsGet();
      set({ settings: loaded, loaded: true });
    } catch {
      set({ loaded: true });
    }
  },

  updateSettings: async (patch) => {
    const next: AppSettings = { ...get().settings, ...patch };
    set({ settings: next });
    if (!hasDaemonRuntime()) {
      return next;
    }
    const saved = await ipc.settingsUpdate(next);
    set({ settings: saved });
    return saved;
  },

  setSettings: (settings) => set({ settings, loaded: true }),
}));
