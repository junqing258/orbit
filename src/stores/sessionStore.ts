import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { Session, SessionStatus, SessionTitleUpdate } from "@/lib/ipc/types";

interface SessionState {
  sessionsByWorkspace: Record<string, Session[]>;
  activeSessionId: string | null;
  scrollOffsets: Record<string, number>;
  titleUpdates: Record<string, SessionTitleUpdate>;
  updateSessionTitle: (update: SessionTitleUpdate) => void;
  loadSessions: (workspaceId: string) => Promise<void>;
  createSession: (
    workspaceId: string,
    opts?: { providerId?: string | null; model?: string | null },
  ) => Promise<Session>;
  selectSession: (sessionId: string | null) => void;
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void;
  archiveSession: (workspaceId: string, sessionId: string) => Promise<void>;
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

  loadSessions: async (workspaceId) => {
    if (!isTauriRuntime()) return;
    const sessions = await ipc.sessionList(workspaceId);
    set((state) => {
      const currentSessions = sessions.map(session => {
        const update = state.titleUpdates[session.id];
        return update && update.updatedAt >= session.updatedAt ? { ...session, title: update.title, updatedAt: update.updatedAt } : session;
      });
      const nextActive =
        state.activeSessionId &&
        sessions.some((s) => s.id === state.activeSessionId)
          ? state.activeSessionId
          : (sessions[0]?.id ?? null);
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
    await get().loadSessions(workspaceId);
    set({ activeSessionId: created.id });
    return created;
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

  archiveSession: async (workspaceId, sessionId) => {
    await ipc.sessionArchive(sessionId, true);
    await get().loadSessions(workspaceId);
  },

  saveScrollOffset: (sessionId, offset) =>
    set((state) => {
      if (state.scrollOffsets[sessionId] === offset) return state;
      return {
        scrollOffsets: { ...state.scrollOffsets, [sessionId]: offset },
      };
    }),
}));
