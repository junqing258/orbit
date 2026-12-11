import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { Session } from "@/lib/ipc/types";
import { useSessionStore } from "./sessionStore";

afterEach(() => vi.restoreAllMocks());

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

  it("keeps archived sessions available without selecting them by default", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    const sessions = useSessionStore.getState().sessionsByWorkspace.ws;
    vi.spyOn(ipc, "sessionList").mockResolvedValue(sessions.map((s, i) => ({ ...s, isArchived: i === 0 })));
    useSessionStore.setState({ activeSessionId: null });
    try {
      await useSessionStore.getState().loadSessions("ws");
      expect(ipc.sessionList).toHaveBeenCalledWith("ws", true);
      expect(useSessionStore.getState().sessionsByWorkspace.ws).toHaveLength(2);
      expect(useSessionStore.getState().activeSessionId).toBe("s2");
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });

  it("does not change selection when archiving a background session", async () => {
    vi.spyOn(ipc, "sessionArchive").mockResolvedValue();
    await useSessionStore.getState().archiveSession("ws", "s2");
    expect(useSessionStore.getState().activeSessionId).toBe("s1");
    expect(useSessionStore.getState().sessionsByWorkspace.ws[1]).toMatchObject({ isArchived: true, status: "archived" });
  });

  it("retains state when archiving fails", async () => {
    vi.spyOn(ipc, "sessionArchive").mockRejectedValue(new Error("无法归档"));
    const before = useSessionStore.getState();
    await expect(before.archiveSession("ws", "s1")).rejects.toThrow("无法归档");
    expect(useSessionStore.getState()).toBe(before);
  });

  it("clears selection and local metadata after deleting the last session", async () => {
    vi.spyOn(ipc, "sessionDelete").mockResolvedValue();
    useSessionStore.setState({
      sessionsByWorkspace: { ws: [useSessionStore.getState().sessionsByWorkspace.ws[0]] },
      scrollOffsets: { s1: 100, other: 20 },
      titleUpdates: { s1: { sessionId: "s1", title: "已命名", updatedAt: 10 } },
    });
    await useSessionStore.getState().deleteSession("ws", "s1");
    expect(useSessionStore.getState()).toMatchObject({ activeSessionId: null, sessionsByWorkspace: { ws: [] }, scrollOffsets: { other: 20 }, titleUpdates: {} });
    expect(useSessionStore.getState().scrollOffsets).not.toHaveProperty("s1");
  });

  it("preserves activeSessionId when loading sessions for a background workspace", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    vi.spyOn(ipc, "sessionList").mockResolvedValue([
      {
        id: "bg-1",
        workspaceId: "ws-bg",
        nativeSessionId: null,
        agentType: "codex",
        providerId: null,
        model: null,
        reasoningEffort: null,
        title: "后台项目会话",
        status: "idle",
        isArchived: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    try {
      await useSessionStore.getState().loadSessions("ws-bg", { preserveActive: true });
      expect(useSessionStore.getState().activeSessionId).toBe("s1");
      expect(useSessionStore.getState().sessionsByWorkspace["ws-bg"]).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });
});
