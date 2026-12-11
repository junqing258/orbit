import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { AppSettings } from "@/lib/ipc/types";

export const DEFAULT_APP_SETTINGS: AppSettings = {
  codexPath: null,
  defaultProviderId: null,
  defaultModel: "gpt-5.3-codex",
  defaultReasoningEffort: "medium",
  approvalPolicy: "on-request",
  sandboxMode: "workspace-write",
  theme: "system",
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
    if (!isTauriRuntime()) {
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
    if (!isTauriRuntime()) {
      return next;
    }
    const saved = await ipc.settingsUpdate(next);
    set({ settings: saved });
    return saved;
  },

  setSettings: (settings) => set({ settings, loaded: true }),
}));
