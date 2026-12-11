import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "./chatStore";

describe("chatStore", () => {
  beforeEach(() => {
    useChatStore.setState({
      activeSessionId: "sess-1",
      ids: [],
      entities: {},
      pendingApprovals: [],
      errorBanner: null,
    });
  });

  it("coalesces streaming deltas for the active session and ignores other sessions", () => {
    useChatStore.getState().applyStreamBatch([
      {
        sessionId: "sess-1",
        taskId: "t1",
        itemId: "item-1",
        kind: "text",
        delta: "Hello ",
      },
      {
        sessionId: "sess-other",
        taskId: "t2",
        itemId: "item-other",
        kind: "text",
        delta: "Should not leak",
      },
      {
        sessionId: "sess-1",
        taskId: "t1",
        itemId: "item-1",
        kind: "text",
        delta: "Orbit!",
      },
    ]);

    const state = useChatStore.getState();
    expect(state.ids).toEqual(["item-1"]);
    expect(state.entities["item-1"].content.text).toBe("Hello Orbit!");
  });

  it("manages approval queue without duplicates on removal", () => {
    useChatStore.getState().addApproval({
      approvalId: "ap-1",
      runtimeId: "rt-1",
      sessionId: "sess-1",
      taskId: "t1",
      kind: "commandExecution",
      summary: "pnpm test",
      detail: {},
    });

    expect(useChatStore.getState().pendingApprovals).toHaveLength(1);
    useChatStore.getState().removeApproval("ap-1");
    expect(useChatStore.getState().pendingApprovals).toHaveLength(0);
  });

  it("keeps a completed native snapshot authoritative over late buffered deltas", () => {
    const store = useChatStore.getState();
    store.applyStreamBatch([{ sessionId: "sess-1", taskId: "t1", itemId: "a", kind: "text", delta: "Hello" }]);
    const startedAt = useChatStore.getState().entities.a.createdAt;
    store.upsertItem({ id: "db-a", nativeItemId: "a", sessionId: "sess-1", taskId: "t1", seq: 2, role: "assistant", msgType: "agentMessage", content: { text: "Hello Orbit!", orbitStatus: "completed" }, createdAt: startedAt + 50 });
    store.applyStreamBatch([{ sessionId: "sess-1", taskId: "t1", itemId: "a", kind: "text", delta: " Orbit!" }]);
    expect(useChatStore.getState().ids).toEqual(["a"]);
    expect(useChatStore.getState().entities.a.content.text).toBe("Hello Orbit!");
    expect(useChatStore.getState().entities.a.createdAt).toBe(startedAt);
  });

  it("retains streamed reasoning when an empty completion snapshot arrives before the last batch", () => {
    const store = useChatStore.getState();
    store.applyStreamBatch([{ sessionId: "sess-1", taskId: "t1", itemId: "r", kind: "reasoning", delta: "先核对" }]);
    store.upsertItem({ id: "db-r", nativeItemId: "r", sessionId: "sess-1", taskId: "t1", seq: 1, role: "assistant", msgType: "reasoning", content: { summary: [], content: [], orbitStatus: "completed" }, createdAt: 1 });
    store.applyStreamBatch([{ sessionId: "sess-1", taskId: "t1", itemId: "r", kind: "reasoning", delta: "配置" }]);
    expect(useChatStore.getState().entities.r.content.text).toBe("先核对配置");
    store.upsertItem({ id: "db-r", nativeItemId: "r", sessionId: "sess-1", taskId: "t1", seq: 1, role: "assistant", msgType: "reasoning", content: { summary: ["先核对配置"], content: [], orbitStatus: "completed" }, createdAt: 1 });
    store.applyStreamBatch([{ sessionId: "sess-1", taskId: "t1", itemId: "r", kind: "reasoning", delta: "配置" }]);
    expect(useChatStore.getState().entities.r.content.summary).toEqual(["先核对配置"]);
    expect(useChatStore.getState().entities.r.content.text).toBeUndefined();
  });

  it("hydrates native keys and preserves deltas arriving while history is loading", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    let finish!: (value: Awaited<ReturnType<typeof ipc.sessionGetMessages>>) => void;
    const request = vi.spyOn(ipc, "sessionGetMessages").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    try {
      const loading = useChatStore.getState().loadSessionMessages("sess-1");
      useChatStore.getState().applyStreamBatch([{ sessionId: "sess-1", taskId: "t", itemId: "native", kind: "text", delta: "new output" }]);
      finish([{ id: "db-uuid", nativeItemId: "native", sessionId: "sess-1", taskId: "t", seq: 1, role: "assistant", msgType: "agentMessage", content: { text: "" }, createdAt: 1 }]);
      await loading;
      expect(useChatStore.getState().ids).toEqual(["native"]);
      expect(useChatStore.getState().entities.native.content.text).toBe("new output");
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
      request.mockRestore();
    }
  });
});
