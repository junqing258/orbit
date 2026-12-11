import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type { StaticServerStatus, StaticSiteEntry } from "@/lib/ipc/types";

interface StaticServerState {
  status: StaticServerStatus | null;
  sites: StaticSiteEntry[];
  loading: boolean;
  error: string | null;
  setStatus: (status: StaticServerStatus) => void;
  loadStatus: () => Promise<void>;
  loadSites: () => Promise<void>;
  refreshAll: () => Promise<void>;
  restartServer: () => Promise<StaticServerStatus | null>;
  publishPath: (path: string, workspaceId: string | null) => Promise<StaticSiteEntry>;
  deleteSite: (slug: string) => Promise<void>;
  clearSites: () => Promise<number>;
}

export const useStaticServerStore = create<StaticServerState>((set, get) => ({
  status: null,
  sites: [],
  loading: false,
  error: null,

  setStatus: (status) => set({ status, error: status.lastError }),

  loadStatus: async () => {
    if (!hasDaemonRuntime()) return;
    try {
      const status = await ipc.staticServerStatus();
      set({ status, error: status.lastError });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  loadSites: async () => {
    if (!hasDaemonRuntime()) return;
    try {
      const sites = await ipc.staticSiteList();
      set({ sites });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  refreshAll: async () => {
    if (!hasDaemonRuntime()) return;
    set({ loading: true, error: null });
    try {
      const [status, sites] = await Promise.all([
        ipc.staticServerStatus(),
        ipc.staticSiteList(),
      ]);
      set({ status, sites, error: status.lastError, loading: false });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        loading: false,
      });
    }
  },

  restartServer: async () => {
    if (!hasDaemonRuntime()) return null;
    set({ loading: true, error: null });
    try {
      const status = await ipc.staticServerRestart();
      const sites = await ipc.staticSiteList();
      set({ status, sites, error: status.lastError, loading: false });
      return status;
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
        loading: false,
      });
      return null;
    }
  },

  publishPath: async (path, workspaceId) => {
    const entry = await ipc.staticSitePublishPath(path, workspaceId);
    await get().refreshAll();
    return entry;
  },

  deleteSite: async (slug) => {
    if (!hasDaemonRuntime()) return;
    await ipc.staticSiteDelete(slug);
    await get().loadSites();
  },

  clearSites: async () => {
    if (!hasDaemonRuntime()) return 0;
    const count = await ipc.staticSiteClear();
    await get().loadSites();
    return count;
  },
}));
