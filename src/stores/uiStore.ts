import { create } from "zustand";

export type RightPanelTab = "diff" | "runtime";
export type ThemeMode = "light" | "dark" | "system";

const THEME_STORAGE_KEY = "orbit-theme";

function loadInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "system";
  const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (saved === "light" || saved === "dark" || saved === "system") {
    return saved;
  }
  return "system";
}

interface UiState {
  theme: ThemeMode;
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  settingsOpen: boolean;
  setTheme: (theme: ThemeMode) => void;
  toggleRightPanel: () => void;
  setRightPanelOpen: (open: boolean) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setSettingsOpen: (open: boolean) => void;
}

export const useUiStore = create<UiState>((set) => ({
  theme: loadInitialTheme(),
  rightPanelOpen: false,
  rightPanelTab: "diff",
  settingsOpen: false,
  setTheme: (theme) => {
    if (typeof window !== "undefined") {
      if (theme === "system") {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, theme);
      }
    }
    set({ theme });
  },
  toggleRightPanel: () =>
    set((state) => ({ rightPanelOpen: !state.rightPanelOpen })),
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
}));
