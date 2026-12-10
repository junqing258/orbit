import { create } from "zustand";

export type RightPanelTab = "diff" | "runtime";

interface UiState {
  theme: "light" | "dark" | "system";
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  settingsOpen: boolean;
  setTheme: (theme: "light" | "dark" | "system") => void;
  toggleRightPanel: () => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setSettingsOpen: (open: boolean) => void;
}

export const useUiStore = create<UiState>((set) => ({
  theme: "dark",
  rightPanelOpen: false,
  rightPanelTab: "diff",
  settingsOpen: false,
  setTheme: (theme) => set({ theme }),
  toggleRightPanel: () =>
    set((state) => ({ rightPanelOpen: !state.rightPanelOpen })),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
}));
