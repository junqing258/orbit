import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { Session } from "@/lib/ipc/types";
import { useSessionStore } from "./sessionStore";

describe("session title updates", () => {
  beforeEach(() => {
    useSessionStore.setState({ activeSessionId: "s1", titleUpdates: {}, sessionsByWorkspace: { ws: ["s1", "s2"].map(id => ({ id, workspaceId: "ws", nativeSessionId: null, agentType: "codex", providerId: null, model: null, reasoningEffort: null, title: "新会话", status: "running", isArchived: false, createdAt: 1, updatedAt: 1 })) } });
  });

  it("keeps a new title when an older session-list request resolves afterward", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    let finish!: (sessions: Session[]) => void;
    const previous = useSessionStore.getState().sessionsByWorkspace.ws;
    const list = vi.spyOn(ipc, "sessionList").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    try {
      const loading = useSessionStore.getState().loadSessions("ws");
      useSessionStore.getState().updateSessionTitle({ sessionId: "s1", title: "自动生成的标题", updatedAt: 20 });
      finish(previous);
      await loading;
      expect(useSessionStore.getState().sessionsByWorkspace.ws[0].title).toBe("自动生成的标题");
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      list.mockRestore();
    }
  });

  it("updates the matching session without switching the active conversation or resetting its status", () => {
    useSessionStore.getState().updateSessionTitle({ sessionId: "s2", title: "审核 FFmpeg 整合方案", updatedAt: 2 });
    const state = useSessionStore.getState();
    expect(state.sessionsByWorkspace.ws[1]).toMatchObject({ title: "审核 FFmpeg 整合方案", status: "running", updatedAt: 2 });
    expect(state.sessionsByWorkspace.ws[0].title).toBe("新会话");
    expect(state.activeSessionId).toBe("s1");
  });

  it("ignores a delayed event older than the currently loaded session title", () => {
    const sessions = useSessionStore.getState().sessionsByWorkspace.ws;
    useSessionStore.setState({ sessionsByWorkspace: { ws: sessions.map(session => session.id === "s1" ? { ...session, title: "手动标题", updatedAt: 30 } : session) } });
    useSessionStore.getState().updateSessionTitle({ sessionId: "s1", title: "过期自动标题", updatedAt: 20 });
    expect(useSessionStore.getState().sessionsByWorkspace.ws[0]).toMatchObject({ title: "手动标题", updatedAt: 30 });
  });
});
