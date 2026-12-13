import { create } from "zustand";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type { Session, SessionStatus, SessionTitleUpdate } from "@/lib/ipc/types";

interface SessionState {
  sessionsByWorkspace: Record<string, Session[]>;
  activeSessionId: string | null;
  scrollOffsets: Record<string, number>;
  titleUpdates: Record<string, SessionTitleUpdate>;
  updateSessionTitle: (update: SessionTitleUpdate) => void;
  loadSessions: (
    workspaceId: string,
    opts?: { preserveActive?: boolean },
  ) => Promise<void>;
  createSession: (
    workspaceId: string | null,
    opts?: { providerId?: string | null; model?: string | null },
  ) => Promise<Session>;
  forkSession: (sessionId: string, messageId: string) => Promise<Session>;
  selectSession: (sessionId: string | null) => void;
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  archiveSession: (workspaceId: string, sessionId: string, archived?: boolean) => Promise<void>;
  archiveAllWorkspaceSessions: (workspaceId: string) => Promise<number>;
  deleteSession: (workspaceId: string, sessionId: string) => Promise<void>;
  clearWorkspaceSessions: (
    workspaceId: string,
    fallbackWorkspaceId?: string | null,
  ) => void;
  saveScrollOffset: (sessionId: string, offset: number) => void;
}

export const useSessionStore = create<SessionState>((set, get) => ({
  sessionsByWorkspace: {},
  activeSessionId: null,
  scrollOffsets: {},
  titleUpdates: {},
  updateSessionTitle: (update) => set(state => {
    const loadedSession = Object.values(state.sessionsByWorkspace).flat().find(session => session.id === update.sessionId);
    if (!update.title.trim() || Math.max(state.titleUpdates[update.sessionId]?.updatedAt ?? 0, loadedSession?.updatedAt ?? 0) > update.updatedAt) return state;
    const sessionsByWorkspace = Object.fromEntries(Object.entries(state.sessionsByWorkspace).map(([workspaceId, sessions]) => [workspaceId, sessions.map(session => session.id === update.sessionId ? { ...session, title: update.title, updatedAt: update.updatedAt } : session)]));
    return { sessionsByWorkspace, titleUpdates: { ...state.titleUpdates, [update.sessionId]: update } };
  }),

  loadSessions: async (workspaceId, opts) => {
    if (!hasDaemonRuntime()) return;
    const preserveActive = opts?.preserveActive ?? false;
    const sessions = await ipc.sessionList(workspaceId, true);
    set((state) => {
      const currentSessions = sessions.map(session => {
        const update = state.titleUpdates[session.id];
        return update && update.updatedAt >= session.updatedAt ? { ...session, title: update.title, updatedAt: update.updatedAt } : session;
      });
      const nextActive = preserveActive
        ? state.activeSessionId
        : state.activeSessionId &&
            sessions.some((s) => s.id === state.activeSessionId)
          ? state.activeSessionId
          : (sessions.find((s) => !s.isArchived)?.id ?? null);
      return {
        sessionsByWorkspace: {
          ...state.sessionsByWorkspace,
          [workspaceId]: currentSessions,
        },
        activeSessionId: nextActive,
      };
    });
  },

  createSession: async (workspaceId, opts) => {
    const created = await ipc.sessionCreate({
      workspaceId,
      providerId: opts?.providerId,
      model: opts?.model,
    });
    if (!workspaceId) {
      await useWorkspaceStore.getState().loadWorkspaces();
      useWorkspaceStore.getState().selectWorkspace(created.workspaceId);
    }
    workspaceId = created.workspaceId;
    if (hasDaemonRuntime()) {
      await get().loadSessions(workspaceId);
    } else {
      set((state) => {
        const existing = state.sessionsByWorkspace[created.workspaceId] ?? [];
        if (existing.some((s) => s.id === created.id)) return state;
        return {
          sessionsByWorkspace: {
            ...state.sessionsByWorkspace,
            [created.workspaceId]: [created, ...existing],
          },
        };
      });
    }
    set({ activeSessionId: created.id });
    return created;
  },

  forkSession: async (sessionId, messageId) => {
    const fork = await ipc.sessionFork(sessionId, messageId);
    set((state) => ({
      sessionsByWorkspace: {
        ...state.sessionsByWorkspace,
        [fork.workspaceId]: [fork, ...(state.sessionsByWorkspace[fork.workspaceId] ?? []).filter((s) => s.id !== fork.id)],
      },
      activeSessionId: state.activeSessionId === sessionId ? fork.id : state.activeSessionId,
    }));
    return fork;
  },

  selectSession: (sessionId) => set({ activeSessionId: sessionId }),

  updateSessionStatus: (sessionId, status) =>
    set((state) => {
      const next: Record<string, Session[]> = {};
      for (const [wsId, list] of Object.entries(state.sessionsByWorkspace)) {
        next[wsId] = list.map((s) =>
          s.id === sessionId ? { ...s, status } : s,
        );
      }
      return { sessionsByWorkspace: next };
    }),

  renameSession: async (sessionId, title) => {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("会话名称不能为空");
    const session = await ipc.sessionRename(sessionId, trimmed);
    get().updateSessionTitle({ sessionId, title: session.title, updatedAt: session.updatedAt });
  },

  archiveSession: async (workspaceId, sessionId, archived = true) => {
    await ipc.sessionArchive(sessionId, archived);
    set((state) => {
      const sessions = (state.sessionsByWorkspace[workspaceId] ?? []).map((session) =>
        session.id === sessionId
          ? { ...session, isArchived: archived, status: archived ? "archived" as const : "idle" as const }
          : session,
      );
      return {
        sessionsByWorkspace: { ...state.sessionsByWorkspace, [workspaceId]: sessions },
        activeSessionId: archived && state.activeSessionId === sessionId
          ? (sessions.find((s) => !s.isArchived)?.id ?? null)
          : state.activeSessionId,
      };
    });
  },

  archiveAllWorkspaceSessions: async (workspaceId) => {
    const targets = (get().sessionsByWorkspace[workspaceId] ?? []).filter(
      (s) => !s.isArchived && s.status !== "running" && s.status !== "waiting_approval",
    );
    if (targets.length === 0) return 0;
    const archivedIds = new Set<string>();
    let firstError: unknown = null;
    for (const session of targets) {
      try {
        await ipc.sessionArchive(session.id, true);
        archivedIds.add(session.id);
      } catch (err) {
        if (!firstError) firstError = err;
      }
    }
    if (archivedIds.size > 0) {
      set((state) => {
        const sessions = (state.sessionsByWorkspace[workspaceId] ?? []).map((session) =>
          archivedIds.has(session.id)
            ? { ...session, isArchived: true, status: "archived" as const }
            : session,
        );
        return {
          sessionsByWorkspace: {
            ...state.sessionsByWorkspace,
            [workspaceId]: sessions,
          },
          activeSessionId:
            state.activeSessionId && archivedIds.has(state.activeSessionId)
              ? (sessions.find((s) => !s.isArchived)?.id ?? null)
              : state.activeSessionId,
        };
      });
    }
    if (firstError) throw firstError;
    return archivedIds.size;
  },

  deleteSession: async (workspaceId, sessionId) => {
    await ipc.sessionDelete(sessionId);
    set((state) => {
      const sessions = (state.sessionsByWorkspace[workspaceId] ?? []).filter((s) => s.id !== sessionId);
      const scrollOffsets = { ...state.scrollOffsets };
      const titleUpdates = { ...state.titleUpdates };
      delete scrollOffsets[sessionId];
      delete titleUpdates[sessionId];
      return {
        sessionsByWorkspace: { ...state.sessionsByWorkspace, [workspaceId]: sessions },
        activeSessionId: state.activeSessionId === sessionId
          ? (sessions.find((s) => !s.isArchived)?.id ?? null)
          : state.activeSessionId,
        scrollOffsets,
        titleUpdates,
      };
    });
  },

  clearWorkspaceSessions: (workspaceId, fallbackWorkspaceId = null) =>
    set((state) => {
      const removed = state.sessionsByWorkspace[workspaceId] ?? [];
      const removedIds = new Set(removed.map((s) => s.id));
      const sessionsByWorkspace = { ...state.sessionsByWorkspace };
      delete sessionsByWorkspace[workspaceId];
      const scrollOffsets = { ...state.scrollOffsets };
      const titleUpdates = { ...state.titleUpdates };
      for (const id of removedIds) {
        delete scrollOffsets[id];
        delete titleUpdates[id];
      }
      const needsFallback =
        state.activeSessionId !== null && removedIds.has(state.activeSessionId);
      const fallbackSessionId = needsFallback
        ? (fallbackWorkspaceId
            ? (sessionsByWorkspace[fallbackWorkspaceId]?.find((s) => !s.isArchived)
                ?.id ?? null)
            : null)
        : state.activeSessionId;
      return {
        sessionsByWorkspace,
        activeSessionId: fallbackSessionId,
        scrollOffsets,
        titleUpdates,
      };
    }),

  saveScrollOffset: (sessionId, offset) =>
    set((state) => {
      if (state.scrollOffsets[sessionId] === offset) return state;
      return {
        scrollOffsets: { ...state.scrollOffsets, [sessionId]: offset },
      };
    }),
}));
