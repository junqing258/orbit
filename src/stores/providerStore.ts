import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type { CcSwitchStatus, Provider, ProviderModel } from "@/lib/ipc/types";

const DEFAULT_PROVIDER_KEY = "__default__";

export function getProviderModelsKey(providerId: string | null): string {
  return providerId ?? DEFAULT_PROVIDER_KEY;
}

function getLocalProviderModels(
  providers: Provider[],
  providerId: string | null,
): ProviderModel[] {
  if (!providerId) return [];
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return [];
  const list: ProviderModel[] = [...(provider.models ?? [])];
  if (
    provider.defaultModel &&
    !list.some((m) => m.id === provider.defaultModel)
  ) {
    list.unshift({
      id: provider.defaultModel,
      displayName: null,
      reasoningLevels: [],
    });
  }
  return list;
}

interface ProviderState {
  providers: Provider[];
  defaultProviderId: string | null;
  ccswitchStatus: CcSwitchStatus | null;
  refreshing: boolean;
  modelsByProvider: Record<string, ProviderModel[]>;
  fetchedModelKeys: Record<string, string>;
  loadingModelsKey: string | null;
  loadProviders: () => Promise<void>;
  refreshProviders: () => Promise<void>;
  setDefaultProvider: (providerId: string | null) => Promise<void>;
  fetchModelsForProvider: (
    providerId: string | null,
    force?: boolean,
  ) => Promise<ProviderModel[]>;
  applyRefreshed: (
    providers: Provider[],
    ccswitchDetected: boolean,
    defaultProviderId?: string | null,
  ) => void;
}

export const useProviderStore = create<ProviderState>((set, get) => ({
  providers: [],
  defaultProviderId: null,
  ccswitchStatus: null,
  refreshing: false,
  modelsByProvider: {},
  fetchedModelKeys: {},
  loadingModelsKey: null,

  loadProviders: async () => {
    if (!hasDaemonRuntime()) return;
    const res = await ipc.providerList();
    set((state) => {
      const nextModels = { ...state.modelsByProvider };
      const nextFetched = { ...state.fetchedModelKeys };
      for (const p of res.providers) {
        const local = getLocalProviderModels(res.providers, p.id);
        if (nextFetched[p.id] && nextFetched[p.id] !== p.configVersion) {
          delete nextFetched[p.id];
          nextModels[p.id] = local;
        } else if (!nextModels[p.id]?.length && local.length > 0) {
          nextModels[p.id] = local;
        }
      }
      return {
        providers: res.providers,
        defaultProviderId: res.defaultProviderId,
        ccswitchStatus: res.ccswitchStatus,
        modelsByProvider: nextModels,
        fetchedModelKeys: nextFetched,
      };
    });
  },

  refreshProviders: async () => {
    if (!hasDaemonRuntime()) return;
    set({ refreshing: true });
    try {
      const res = await ipc.providerRefresh();
      set((state) => {
        const nextModels: Record<string, ProviderModel[]> = {};
        for (const p of res.providers) {
          const local = getLocalProviderModels(res.providers, p.id);
          if (local.length > 0) {
            nextModels[p.id] = local;
          }
        }
        if (state.modelsByProvider[DEFAULT_PROVIDER_KEY]) {
          nextModels[DEFAULT_PROVIDER_KEY] =
            state.modelsByProvider[DEFAULT_PROVIDER_KEY];
        }
        return {
          providers: res.providers,
          defaultProviderId: res.defaultProviderId,
          ccswitchStatus: res.ccswitchStatus,
          modelsByProvider: nextModels,
          fetchedModelKeys: {},
        };
      });
    } finally {
      set({ refreshing: false });
    }
  },

  setDefaultProvider: async (providerId) => {
    await ipc.providerSetDefault(providerId);
    set({ defaultProviderId: providerId });
  },

  fetchModelsForProvider: async (providerId, force = false) => {
    const key = getProviderModelsKey(providerId);
    const state = get();
    const provider = providerId
      ? state.providers.find((p) => p.id === providerId)
      : undefined;
    const version = provider?.configVersion ?? "default";
    const localModels = getLocalProviderModels(state.providers, providerId);

    if (!force && state.fetchedModelKeys[key] === version) {
      return state.modelsByProvider[key] ?? localModels;
    }

    if (localModels.length > 0 && !state.modelsByProvider[key]?.length) {
      set((s) => ({
        modelsByProvider: { ...s.modelsByProvider, [key]: localModels },
      }));
    }

    if (!hasDaemonRuntime()) {
      return localModels;
    }

    set({ loadingModelsKey: key });
    try {
      const fetched = await ipc.providerListModels(providerId);
      const resolved = fetched.length > 0 ? fetched : localModels;
      set((s) => ({
        modelsByProvider: { ...s.modelsByProvider, [key]: resolved },
        fetchedModelKeys: { ...s.fetchedModelKeys, [key]: version },
        loadingModelsKey: s.loadingModelsKey === key ? null : s.loadingModelsKey,
      }));
      return resolved;
    } catch {
      set((s) => ({
        loadingModelsKey: s.loadingModelsKey === key ? null : s.loadingModelsKey,
      }));
      return localModels;
    }
  },

  applyRefreshed: (providers, ccswitchDetected, defaultProviderId) =>
    set((state) => {
      const nextModels = { ...state.modelsByProvider };
      const nextFetched = { ...state.fetchedModelKeys };
      for (const p of providers) {
        const local = getLocalProviderModels(providers, p.id);
        if (nextFetched[p.id] && nextFetched[p.id] !== p.configVersion) {
          delete nextFetched[p.id];
          nextModels[p.id] = local;
        } else if (!nextModels[p.id]?.length && local.length > 0) {
          nextModels[p.id] = local;
        }
      }
      return {
        providers,
        defaultProviderId:
          defaultProviderId !== undefined
            ? defaultProviderId
            : state.defaultProviderId,
        modelsByProvider: nextModels,
        fetchedModelKeys: nextFetched,
        ccswitchStatus: state.ccswitchStatus
          ? { ...state.ccswitchStatus, installed: ccswitchDetected }
          : null,
      };
    }),
}));
