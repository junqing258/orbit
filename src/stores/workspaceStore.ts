import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type { Workspace } from "@/lib/ipc/types";
import { useSessionStore } from "@/stores/sessionStore";

const PINNED_WORKSPACES_KEY = "orbit-pinned-workspaces";
const COLLAPSED_WORKSPACES_KEY = "orbit-collapsed-workspaces";

function loadIdList(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const storage = window.localStorage;
    if (typeof storage?.getItem !== "function") return [];
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // Ignore storage access errors in restricted runtimes
  }
  return [];
}

function saveIdList(key: string, ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    if (typeof storage?.setItem !== "function") return;
    if (ids.length === 0) {
      storage.removeItem?.(key);
    } else {
      storage.setItem(key, JSON.stringify(ids));
    }
  } catch {
    // Ignore storage access errors in restricted runtimes
  }
}

interface WorkspaceState {
  workspaces: Workspace[];
  activeWorkspaceId: string | null;
  pinnedWorkspaceIds: string[];
  collapsedWorkspaceIds: string[];
  loading: boolean;
  loadWorkspaces: () => Promise<void>;
  addWorkspaceFromDialog: () => Promise<Workspace | null>;
  selectWorkspace: (id: string) => void;
  renameWorkspace: (id: string, name: string) => Promise<void>;
  removeWorkspace: (id: string) => Promise<void>;
  togglePinWorkspace: (id: string) => void;
  toggleWorkspaceCollapsed: (id: string) => void;
  setWorkspaceCollapsed: (id: string, collapsed: boolean) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  workspaces: [],
  activeWorkspaceId: null,
  pinnedWorkspaceIds: loadIdList(PINNED_WORKSPACES_KEY),
  collapsedWorkspaceIds: loadIdList(COLLAPSED_WORKSPACES_KEY),
  loading: false,

  loadWorkspaces: async () => {
    if (!hasDaemonRuntime()) return;
    set({ loading: true });
    try {
      const workspaces = await ipc.workspaceList();
      const validIds = new Set(workspaces.map((w) => w.id));
      const pinnedWorkspaceIds = get().pinnedWorkspaceIds.filter((id) =>
        validIds.has(id),
      );
      const collapsedWorkspaceIds = get().collapsedWorkspaceIds.filter((id) =>
        validIds.has(id),
      );
      saveIdList(PINNED_WORKSPACES_KEY, pinnedWorkspaceIds);
      saveIdList(COLLAPSED_WORKSPACES_KEY, collapsedWorkspaceIds);
      const current = get().activeWorkspaceId;
      set({
        workspaces,
        pinnedWorkspaceIds,
        collapsedWorkspaceIds,
        activeWorkspaceId:
          current && (current === "__bot__" || workspaces.some((w) => w.id === current))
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
    get().setWorkspaceCollapsed(ws.id, false);
    set({ activeWorkspaceId: ws.id });
    return ws;
  },

  selectWorkspace: (id) => set({ activeWorkspaceId: id }),

  renameWorkspace: async (id, name) => {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("项目名称不能为空");
    await ipc.workspaceRename(id, trimmed);
    const now = Date.now();
    set((state) => ({
      workspaces: state.workspaces.map((ws) =>
        ws.id === id ? { ...ws, name: trimmed, updatedAt: now } : ws,
      ),
    }));
  },

  removeWorkspace: async (id) => {
    await ipc.workspaceRemove(id);
    const prev = get();
    const remaining = prev.workspaces.filter((ws) => ws.id !== id);
    const nextActiveId =
      prev.activeWorkspaceId === id
        ? (remaining[0]?.id ?? null)
        : prev.activeWorkspaceId;
    const pinnedWorkspaceIds = prev.pinnedWorkspaceIds.filter((pid) => pid !== id);
    const collapsedWorkspaceIds = prev.collapsedWorkspaceIds.filter(
      (cid) => cid !== id,
    );
    saveIdList(PINNED_WORKSPACES_KEY, pinnedWorkspaceIds);
    saveIdList(COLLAPSED_WORKSPACES_KEY, collapsedWorkspaceIds);
    set({
      workspaces: remaining,
      activeWorkspaceId: nextActiveId,
      pinnedWorkspaceIds,
      collapsedWorkspaceIds,
    });
    useSessionStore.getState().clearWorkspaceSessions(id, nextActiveId);
    await get().loadWorkspaces();
  },

  togglePinWorkspace: (id) => {
    const current = get().pinnedWorkspaceIds;
    const next = current.includes(id)
      ? current.filter((pid) => pid !== id)
      : [id, ...current];
    saveIdList(PINNED_WORKSPACES_KEY, next);
    set({ pinnedWorkspaceIds: next });
  },

  toggleWorkspaceCollapsed: (id) => {
    const current = get().collapsedWorkspaceIds;
    const next = current.includes(id)
      ? current.filter((cid) => cid !== id)
      : [...current, id];
    saveIdList(COLLAPSED_WORKSPACES_KEY, next);
    set({ collapsedWorkspaceIds: next });
  },

  setWorkspaceCollapsed: (id, collapsed) => {
    const current = get().collapsedWorkspaceIds;
    const isCollapsed = current.includes(id);
    if (collapsed === isCollapsed) return;
    const next = collapsed
      ? [...current, id]
      : current.filter((cid) => cid !== id);
    saveIdList(COLLAPSED_WORKSPACES_KEY, next);
    set({ collapsedWorkspaceIds: next });
  },
}));
