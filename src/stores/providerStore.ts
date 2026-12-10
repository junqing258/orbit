import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { CcSwitchStatus, Provider } from "@/lib/ipc/types";

interface ProviderState {
  providers: Provider[];
  defaultProviderId: string | null;
  ccswitchStatus: CcSwitchStatus | null;
  refreshing: boolean;
  loadProviders: () => Promise<void>;
  refreshProviders: () => Promise<void>;
  setDefaultProvider: (providerId: string | null) => Promise<void>;
  applyRefreshed: (providers: Provider[], ccswitchDetected: boolean) => void;
}

export const useProviderStore = create<ProviderState>((set) => ({
  providers: [],
  defaultProviderId: null,
  ccswitchStatus: null,
  refreshing: false,

  loadProviders: async () => {
    if (!isTauriRuntime()) return;
    const res = await ipc.providerList();
    set({
      providers: res.providers,
      defaultProviderId: res.defaultProviderId,
      ccswitchStatus: res.ccswitchStatus,
    });
  },

  refreshProviders: async () => {
    if (!isTauriRuntime()) return;
    set({ refreshing: true });
    try {
      const res = await ipc.providerRefresh();
      set({
        providers: res.providers,
        defaultProviderId: res.defaultProviderId,
        ccswitchStatus: res.ccswitchStatus,
      });
    } finally {
      set({ refreshing: false });
    }
  },

  setDefaultProvider: async (providerId) => {
    await ipc.providerSetDefault(providerId);
    set({ defaultProviderId: providerId });
  },

  applyRefreshed: (providers, ccswitchDetected) =>
    set((state) => ({
      providers,
      ccswitchStatus: state.ccswitchStatus
        ? { ...state.ccswitchStatus, installed: ccswitchDetected }
        : null,
    })),
}));
