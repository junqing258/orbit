import { beforeEach, describe, expect, it } from "vitest";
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
});
