import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import { useChatStore } from "./chatStore";
import { useSessionStore } from "./sessionStore";
import { useMessageQueueStore } from "./messageQueueStore";

const settings = {
  providerId: "provider-1",
  model: "model-a",
  reasoningEffort: "high",
};
const result = (text: string) => ({
  taskId: `task-${text}`,
  runtimeId: "rt",
  userMessage: {
    id: `user-${text}`,
    sessionId: "s1",
    taskId: `task-${text}`,
    nativeItemId: null,
    seq: 1,
    role: "user",
    msgType: "text",
    content: { text },
    createdAt: Date.now(),
  },
});
const status = (sid: string) =>
  Object.values(useSessionStore.getState().sessionsByWorkspace)
    .flat()
    .find((s) => s.id === sid)?.status;

describe("session message queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useChatStore.setState({
      activeSessionId: "s1",
      ids: [],
      entities: {},
      errorBanner: null,
    });
    useSessionStore.setState({
      activeSessionId: "s1",
      sessionsByWorkspace: {
        ws: ["s1", "s2"].map((id) => ({
          id,
          workspaceId: "ws",
          nativeSessionId: null,
          agentType: "codex",
          providerId: null,
          model: null,
          reasoningEffort: null,
          title: id,
          status: "running",
          isArchived: false,
          createdAt: 0,
          updatedAt: 0,
        })),
      },
    });
    useMessageQueueStore.setState({
      queues: {},
      paused: {},
      dispatching: {},
      activeTurns: {},
      timings: {},
      messageRowKeys: {},
      handledTerminals: {},
      immediateSends: {},
    });
  });

  it("waits while running, then dispatches FIFO exactly once with captured settings", async () => {
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockImplementation(async (input) => result(input.prompt));
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    queue.enqueue("s1", { prompt: "two", ...settings, model: "model-b" });
    expect(send).not.toHaveBeenCalled();
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "completed",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenNthCalledWith(1, {
      sessionId: "s1",
      prompt: "one",
      ...settings,
    });
    expect(status("s1")).toBe("running");
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "completed",
    });
    expect(send).toHaveBeenCalledTimes(1);
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "task-one",
      status: "completed",
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      sessionId: "s1",
      prompt: "two",
      ...settings,
      model: "model-b",
    });
    expect(useMessageQueueStore.getState().queues.s1).toEqual([]);
  });

  it("interrupts the active turn and sends the selected entry before the remaining queue", async () => {
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockImplementation(async (input) => result(input.prompt));
    const interrupt = vi
      .spyOn(ipc, "agentInterruptTurn")
      .mockResolvedValue(undefined);
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    const selected = queue.enqueue("s1", { prompt: "two", ...settings });
    queue.enqueue("s1", { prompt: "three", ...settings });
    await queue.sendNow("s1", selected);
    expect(interrupt).toHaveBeenCalledWith("s1");
    expect(send).not.toHaveBeenCalled();
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "interrupted",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: "two",
      ...settings,
    });
    expect(
      useMessageQueueStore.getState().queues.s1.map((item) => item.prompt),
    ).toEqual(["one", "three"]);
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "task-two",
      status: "completed",
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      sessionId: "s1",
      prompt: "one",
      ...settings,
    });
  });

  it("sends a selected paused entry immediately without resuming the rest of the queue", async () => {
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockImplementation(async (input) => result(input.prompt));
    const queue = useMessageQueueStore.getState();
    queue.pause("s1");
    queue.enqueue("s1", { prompt: "one", ...settings });
    const selected = queue.enqueue("s1", { prompt: "two", ...settings });
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    await queue.sendNow("s1", selected);
    expect(send).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: "two",
      ...settings,
    });
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "task-two",
      status: "completed",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
    expect(useMessageQueueStore.getState().queues.s1[0].prompt).toBe("one");
  });

  it("retains the selected entry if interruption fails and blocks duplicate immediate sends", async () => {
    let fail!: (error: Error) => void;
    const interrupt = vi.spyOn(ipc, "agentInterruptTurn").mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const send = vi.spyOn(ipc, "agentSendTurn");
    const queue = useMessageQueueStore.getState();
    const selected = queue.enqueue("s1", { prompt: "keep", ...settings });
    const first = queue.sendNow("s1", selected);
    await queue.sendNow("s1", selected);
    expect(interrupt).toHaveBeenCalledTimes(1);
    fail(new Error("could not interrupt"));
    await first;
    expect(send).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().queues.s1[0].prompt).toBe("keep");
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
    expect(useMessageQueueStore.getState().immediateSends.s1).toBeUndefined();
  });

  it("waits for startup before interrupting and never dispatches two turns concurrently", async () => {
    let started!: (value: ReturnType<typeof result>) => void;
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          started = resolve;
        }),
      )
      .mockResolvedValueOnce(result("selected"));
    const interrupt = vi
      .spyOn(ipc, "agentInterruptTurn")
      .mockResolvedValue(undefined);
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "starting", ...settings });
    const selected = queue.enqueue("s1", { prompt: "selected", ...settings });
    await queue.sendNow("s1", selected);
    expect(interrupt).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    started(result("starting"));
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledWith("s1"));
    expect(send).toHaveBeenCalledTimes(1);
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "task-starting",
      status: "interrupted",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({
      sessionId: "s1",
      prompt: "selected",
      ...settings,
    });
  });

  it("cancels a pending immediate send when the user explicitly stops", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockResolvedValue(undefined);
    const send = vi.spyOn(ipc, "agentSendTurn");
    const queue = useMessageQueueStore.getState();
    const selected = queue.enqueue("s1", {
      prompt: "keep queued",
      ...settings,
    });
    await queue.sendNow("s1", selected);
    await queue.stop("s1");
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "interrupted",
    });
    expect(send).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().queues.s1[0].prompt).toBe(
      "keep queued",
    );
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
    expect(useMessageQueueStore.getState().immediateSends.s1).toBeUndefined();
  });

  it("does not let an old interruption failure cancel a newer immediate send for the same entry", async () => {
    let failFirst!: (error: Error) => void;
    vi.spyOn(ipc, "agentInterruptTurn")
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failFirst = reject;
        }),
      )
      .mockResolvedValue(undefined);
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockResolvedValue(result("selected"));
    const queue = useMessageQueueStore.getState();
    const selected = queue.enqueue("s1", { prompt: "selected", ...settings });
    const oldRequest = queue.sendNow("s1", selected);
    await queue.stop("s1");
    await queue.sendNow("s1", selected);
    failFirst(new Error("old interruption failed"));
    await oldRequest;
    expect(useMessageQueueStore.getState().immediateSends.s1?.id).toBe(
      selected,
    );
    expect(useChatStore.getState().errorBanner).toBeNull();
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "interrupted",
    });
    expect(send).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: "selected",
      ...settings,
    });
  });

  it("ignores an old interrupt rejection after the previous task already completed", async () => {
    let fail!: (error: Error) => void;
    vi.spyOn(ipc, "agentInterruptTurn").mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockResolvedValue(result("selected"));
    const queue = useMessageQueueStore.getState();
    const selected = queue.enqueue("s1", { prompt: "selected", ...settings });
    const pending = queue.sendNow("s1", selected);
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "completed",
    });
    fail(new Error("previous turn already ended"));
    await pending;
    expect(send).toHaveBeenCalledTimes(1);
    expect(useMessageQueueStore.getState().paused.s1).toBe(false);
    expect(useChatStore.getState().errorBanner).toBeNull();
    expect(status("s1")).toBe("running");
  });

  it("allows a new message after stopping when no previous messages remain queued", async () => {
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockResolvedValue(result("fresh"));
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    useMessageQueueStore.getState().pause("s1");
    useMessageQueueStore
      .getState()
      .enqueue("s1", { prompt: "fresh", ...settings });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it("sends directly after a failed task when no previous messages remain queued", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue(result("fresh"));
    const queue = useMessageQueueStore.getState();
    await queue.handleTaskStatus({
      sessionId: "s1", taskId: "failed-task", status: "failed", errorMessage: "offline",
    });
    expect(status("s1")).toBe("error");
    queue.enqueue("s1", { prompt: "fresh", ...settings });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(useMessageQueueStore.getState().queues.s1).toEqual([]));
    expect(useMessageQueueStore.getState().paused.s1).toBe(false);
    expect(useChatStore.getState().errorBanner).toBeNull();
  });

  it("preserves pending messages paused by failure when another message is added", async () => {
    const send = vi.spyOn(ipc, "agentSendTurn").mockResolvedValue(result("fresh"));
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "pending", ...settings });
    await queue.handleTaskStatus({ sessionId: "s1", taskId: "failed-task", status: "failed" });
    queue.enqueue("s1", { prompt: "fresh", ...settings });
    expect(send).not.toHaveBeenCalled();
    expect(useMessageQueueStore.getState().queues.s1.map((entry) => entry.prompt)).toEqual(["pending", "fresh"]);
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
  });

  it("retains and pauses queued messages after interruption or a failed send until resumed", async () => {
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(result("keep"));
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "keep", ...settings });
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "interrupted",
    });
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
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockResolvedValue(result("edited"));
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
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "previous",
      status: "completed",
    });
    expect(send).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: "edited",
      ...settings,
    });
    expect(useMessageQueueStore.getState().queues.s2[0].prompt).toBe("other");
    expect(useChatStore.getState().entities["user-edited"]).toBeDefined();
  });

  it("serializes completion arriving before the send RPC returns", async () => {
    let resolveFirst!: (value: ReturnType<typeof result>) => void;
    const first = new Promise<ReturnType<typeof result>>((resolve) => {
      resolveFirst = resolve;
    });
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(result("two"));
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    queue.enqueue("s1", { prompt: "two", ...settings });
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "native-one",
      status: "completed",
    });
    expect(send).toHaveBeenCalledTimes(1);
    resolveFirst(result("one"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(status("s1")).toBe("running");
    expect(
      useMessageQueueStore.getState().timings["user-one"].completedAt,
    ).toBeTypeOf("number");
  });

  it("defers a stop during runtime startup until the send RPC can be interrupted", async () => {
    let finish!: (value: ReturnType<typeof result>) => void;
    vi.spyOn(ipc, "agentSendTurn").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const interrupt = vi
      .spyOn(ipc, "agentInterruptTurn")
      .mockResolvedValue(undefined);
    useSessionStore.getState().updateSessionStatus("s1", "idle");
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "one", ...settings });
    await queue.stop("s1");
    expect(interrupt).not.toHaveBeenCalled();
    finish(result("one"));
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledWith("s1"));
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
  });

  it("reconciles an absent backend task instead of leaving the conversation running", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockRejectedValue(
      new Error("当前会话没有正在运行的任务"),
    );
    const queue = useMessageQueueStore.getState();
    queue.enqueue("s1", { prompt: "keep queued", ...settings });
    useMessageQueueStore.setState({
      activeTurns: {
        s1: { messageId: "user-old", taskId: "old-task", startedAt: 100 },
      },
    });
    await queue.stop("s1");
    expect(status("s1")).toBe("idle");
    expect(useMessageQueueStore.getState().activeTurns.s1).toBeUndefined();
    expect(useMessageQueueStore.getState().timings["user-old"]).toMatchObject({
      status: "interrupted",
      startedAt: 100,
    });
    expect(useMessageQueueStore.getState().queues.s1[0].prompt).toBe(
      "keep queued",
    );
    expect(useMessageQueueStore.getState().paused.s1).toBe(true);
    expect(useChatStore.getState().errorBanner).toBeNull();
  });

  it("preserves an active task when stopping fails for an unrelated reason", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockRejectedValue(
      new Error("connection unavailable"),
    );
    useMessageQueueStore.setState({
      activeTurns: {
        s1: { messageId: "user-old", taskId: "old-task", startedAt: 100 },
      },
    });
    await expect(useMessageQueueStore.getState().stop("s1")).rejects.toThrow(
      "connection unavailable",
    );
    expect(status("s1")).toBe("running");
    expect(useMessageQueueStore.getState().activeTurns.s1?.taskId).toBe(
      "old-task",
    );
  });

  it("sends an immediate message after the backend confirms there is no current task", async () => {
    vi.spyOn(ipc, "agentInterruptTurn").mockResolvedValue({
      outcome: "already_stopped",
      taskId: null,
    });
    const send = vi
      .spyOn(ipc, "agentSendTurn")
      .mockResolvedValue(result("selected"));
    const queue = useMessageQueueStore.getState();
    const selected = queue.enqueue("s1", { prompt: "selected", ...settings });
    await queue.sendNow("s1", selected);
    expect(send).toHaveBeenCalledWith({
      sessionId: "s1",
      prompt: "selected",
      ...settings,
    });
    expect(status("s1")).toBe("running");
    expect(useChatStore.getState().errorBanner).toBeNull();
  });

  it("does not let a late missing-task result stop a newer turn", async () => {
    let finish!: (value: { outcome: "already_stopped"; taskId: null }) => void;
    vi.spyOn(ipc, "agentInterruptTurn").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.spyOn(ipc, "agentSendTurn").mockResolvedValue(result("new"));
    const queue = useMessageQueueStore.getState();
    const old = { messageId: "old-user", taskId: "old-task", startedAt: 100 };
    useMessageQueueStore.setState({ activeTurns: { s1: old } });
    queue.enqueue("s1", { prompt: "new", ...settings });
    const stopping = queue.stop("s1");
    await queue.handleTaskStatus({
      sessionId: "s1",
      taskId: "old-task",
      status: "completed",
    });
    await queue.resume("s1");
    finish({ outcome: "already_stopped", taskId: null });
    await stopping;
    expect(status("s1")).toBe("running");
    expect(useMessageQueueStore.getState().activeTurns.s1?.taskId).toBe(
      "task-new",
    );
    expect(useChatStore.getState().errorBanner).toBeNull();
  });
});
