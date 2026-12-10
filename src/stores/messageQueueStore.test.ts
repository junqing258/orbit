import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "./chatStore";
import { useSessionStore } from "./sessionStore";
import { useMessageQueueStore } from "./messageQueueStore";

const settings = { providerId: "provider-1", model: "model-a", reasoningEffort: "high" };
const result = (text: string) => ({ taskId: `task-${text}`, runtimeId: "rt", userMessage: { id: `user-${text}`, sessionId: "s1", taskId: `task-${text}`, nativeItemId: null, seq: 1, role: "user", msgType: "text", content: { text }, createdAt: Date.now() } });
const status = (sid: string) => Object.values(useSessionStore.getState().sessionsByWorkspace).flat().find(s => s.id === sid)?.status;

describe("session message queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useChatStore.setState({ activeSessionId: "s1", ids: [], entities: {}, errorBanner: null });
    useSessionStore.setState({ activeSessionId: "s1", sessionsByWorkspace: { ws: ["s1", "s2"].map(id => ({ id, workspaceId: "ws", nativeSessionId: null, agentType: "codex", providerId: null, model: null, reasoningEffort: null, title: id, status: "running", isArchived: false, createdAt: 0, updatedAt: 0 })) } });
    useMessageQueueStore.setState({ queues: {}, paused: {}, dispatching: {}, activeTurns: {}, timings: {}, handledTerminals: {} });
  });

  it("waits while running, then dispatches FIFO exactly once with captured settings", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockImplementation(async input => result(input.prompt));
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    queue.enqueue("s1", { prompt: "two", ...settings, model: "model-b" });
    expect(send).not.toHaveBeenCalled();
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "previous", status: "completed" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenNthCalledWith(1, { sessionId: "s1", prompt: "one", ...settings });
    expect(status("s1")).toBe("running");
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "previous", status: "completed" });
    expect(send).toHaveBeenCalledTimes(1);
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "task-one", status: "completed" });
    expect(send).toHaveBeenNthCalledWith(2, { sessionId: "s1", prompt: "two", ...settings, model: "model-b" });
    expect(useMessageQueueStore.getState().queues.s1).toEqual([]);
  });

  it("retains and pauses queued messages after interruption or a failed send until resumed", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(result("keep"));
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "keep", ...settings });
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "previous", status: "interrupted" });
    expect(send).not.toHaveBeenCalled();
    await queue.resume("s1");
    expect(useMessageQueueStore.getState().queues.s1[0].prompt).toBe("keep");
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
    expect(status("s1")).toBe("error");
    await queue.resume("s1");
    expect(send).toHaveBeenCalledTimes(2);
    expect(useMessageQueueStore.getState().queues.s1).toEqual([]);
  });

  it("edits/removes pending entries without touching another session and blocks while awaiting approval", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue(result("edited"));
    const queue = useMessageQueueStore.getState();
    const first = queue.enqueue("s1", { prompt: "old", ...settings });
    const second = queue.enqueue("s1", { prompt: "remove", ...settings });
    queue.enqueue("s2", { prompt: "other", ...settings });
    queue.edit("s1", first, "edited");
    queue.remove("s1", second);
    useSessionStore.getState().updateSessionStatus("s1", "waiting_approval");
    await queue.resume("s1");
    expect(send).not.toHaveBeenCalled();
    useSessionStore.setState({ activeSessionId: "s2" });
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "previous", status: "completed" });
    expect(send).toHaveBeenCalledWith({ sessionId: "s1", prompt: "edited", ...settings });
    expect(useMessageQueueStore.getState().queues.s2[0].prompt).toBe("other");
    expect(useChatStore.getState().entities["user-edited"]).toBeDefined();
  });

  it("serializes completion arriving before the send RPC returns", async () => {
    let resolveFirst!: (value: ReturnType<typeof result>) => void;
    const first = new Promise<ReturnType<typeof result>>(resolve => { resolveFirst = resolve; });
    const send = vi.spyOn(ipc, "agentSendTurn").mockReturnValueOnce(first).mockResolvedValueOnce(result("two"));
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    queue.enqueue("s1", { prompt: "two", ...settings });
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "native-one", status: "completed" });
    expect(send).toHaveBeenCalledTimes(1);
    resolveFirst(result("one"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(status("s1")).toBe("running");
    expect(useMessageQueueStore.getState().timings["user-one"].completedAt).toBeTypeOf("number");
  });
});
