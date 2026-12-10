import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { Workspace } from "@/lib/ipc/types";

interface WorkspaceState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  loading: boolean;
  loadWorkspaces: () => Promise<void>;
  addWorkspaceFromDialog: () => Promise<Workspace | null>;
  selectWorkspace: (id: string) => void;
  removeWorkspace: (id: string) => Promise<void>;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  loading: false,

  loadWorkspaces: async () => {
    if (!isTauriRuntime()) return;
    set({ loading: true });
    try {
      const workspaces = await ipc.workspaceList();
      const current = get().activeWorkspaceId;
      set({
        workspaces,
        activeWorkspaceId:
          current && workspaces.some((w) => w.id === current)
            ? current
            : (workspaces[0]?.id ?? null),
      });
    } finally {
      set({ loading: false });
    }
  },

  addWorkspaceFromDialog: async () => {
    const dir = await ipc.pickDirectory();
    if (!dir) return null;
    const ws = await ipc.workspaceAdd(dir);
    await get().loadWorkspaces();
    set({ activeWorkspaceId: ws.id });
    return ws;
  },

  selectWorkspace: (id) => set({ activeWorkspaceId: id }),

  removeWorkspace: async (id) => {
    await ipc.workspaceRemove(id);
    await get().loadWorkspaces();
  },
}));
