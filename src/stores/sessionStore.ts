import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type { Session, SessionStatus } from "@/lib/ipc/types";

interface SessionState {
  sessionsByWorkspace: Record<string, Session[]>;
  activeSessionId: string | null;
  scrollOffsets: Record<string, number>;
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

  loadSessions: async (workspaceId) => {
    if (!isTauriRuntime()) return;
    const sessions = await ipc.sessionList(workspaceId);
    set((state) => {
      const nextActive =
        state.activeSessionId &&
        sessions.some((s) => s.id === state.activeSessionId)
          ? state.activeSessionId
          : (sessions[0]?.id ?? null);
      return {
        sessionsByWorkspace: {
          ...state.sessionsByWorkspace,
          [workspaceId]: sessions,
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
    set((state) => ({
      scrollOffsets: { ...state.scrollOffsets, [sessionId]: offset },
    })),
}));
