import { create } from "zustand";

export type RightPanelTab = "diff" | "runtime" | "preview";
export type SettingsTabKey =
  | "providers"
  | "engine"
  | "prompts"
  | "preview"
  | "bot"
  | "appearance";
export type ThemeMode = "light" | "dark" | "system";

const THEME_STORAGE_KEY = "orbit-theme";

function loadInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    const storage = window.localStorage;
    if (typeof storage?.getItem !== "function") return "system";
    const saved = storage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") {
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted runtimes
  }
  return "system";
}

interface UiState {
  theme: ThemeMode;
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  settingsOpen: boolean;
  settingsTab: SettingsTabKey;
  setTheme: (theme: ThemeMode) => void;
  toggleRightPanel: () => void;
  setRightPanelOpen: (open: boolean) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsTab: (tab: SettingsTabKey) => void;
  openSettingsTab: (tab: SettingsTabKey) => void;
}

export const useUiStore = create<UiState>((set) => ({
  theme: loadInitialTheme(),
  rightPanelOpen: false,
  rightPanelTab: "diff",
  settingsOpen: false,
  settingsTab: "providers",
  setTheme: (theme) => {
    if (typeof window !== "undefined") {
      try {
        const storage = window.localStorage;
        if (theme === "system") {
          storage?.removeItem?.(THEME_STORAGE_KEY);
        } else {
          storage?.setItem?.(THEME_STORAGE_KEY, theme);
        }
      } catch {
        // Ignore storage access errors in restricted runtimes
      }
    }
    set({ theme });
  },
  toggleRightPanel: () =>
    set((state) => ({ rightPanelOpen: !state.rightPanelOpen })),
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setSettingsTab: (settingsTab) => set({ settingsTab }),
  openSettingsTab: (settingsTab) => set({ settingsOpen: true, settingsTab }),
}));
