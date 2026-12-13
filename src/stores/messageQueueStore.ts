import { create } from "zustand";
import { ipc } from "@/lib/ipc/client";
import type { TaskStatus, TurnAttachment } from "@/lib/ipc/types";
import { useChatStore } from "./chatStore";
import { useSessionStore } from "./sessionStore";

export interface QueuedMessage {
  id: string;
  prompt: string;
  providerId: string | null;
  model: string | null;
  reasoningEffort: string;
  approvalPolicy?: string | null;
  attachments?: TurnAttachment[];
}
export interface TaskStatusEvent {
  sessionId: string;
  taskId: string;
  status: TaskStatus;
  errorMessage?: string | null;
}
export interface TurnTiming {
  startedAt: number;
  completedAt?: number;
  status?: TaskStatus;
}
export interface Dispatch {
  id: string;
  prompt: string;
  attachments?: TurnAttachment[];
  startedAt: number;
  existingMessageIds?: Record<string, true>;
  terminal?: TaskStatusEvent;
  stopRequested?: boolean;
}
interface ActiveTurn {
  messageId: string;
  taskId: string;
  startedAt: number;
}
interface ImmediateSend {
  id: string;
  wasPaused: boolean;
}
interface MessageQueueState {
  queues: Record<string, QueuedMessage[]>;
  paused: Record<string, boolean>;
  dispatching: Record<string, Dispatch | undefined>;
  activeTurns: Record<string, ActiveTurn | undefined>;
  timings: Record<string, TurnTiming>;
  messageRowKeys: Record<string, string>;
  handledTerminals: Record<string, boolean>;
  immediateSends: Record<string, ImmediateSend | undefined>;
  sendNow: (sessionId: string, id: string) => Promise<void>;
  enqueue: (sessionId: string, input: Omit<QueuedMessage, "id">, requestId?: string) => string;
  edit: (sessionId: string, id: string, prompt: string) => void;
  remove: (sessionId: string, id: string) => void;
  pause: (sessionId: string) => void;
  stop: (sessionId: string) => Promise<void>;
  resume: (sessionId: string) => Promise<void>;
  drain: (sessionId: string) => Promise<void>;
  handleTaskStatus: (event: TaskStatusEvent) => Promise<void>;
}

function sessionStatus(sessionId: string) {
  return Object.values(useSessionStore.getState().sessionsByWorkspace)
    .flat()
    .find((session) => session.id === sessionId)?.status;
}

async function requestInterrupt(sessionId: string) {
  const dispatch = useMessageQueueStore.getState().dispatching[sessionId];
  if (dispatch) {
    useMessageQueueStore.setState((state) => ({
      dispatching: {
        ...state.dispatching,
        [sessionId]: { ...dispatch, stopRequested: true },
      },
    }));
  } else {
    await interruptActiveTurn(sessionId);
  }
}

async function interruptActiveTurn(sessionId: string) {
  const before = useMessageQueueStore.getState();
  const active = before.activeTurns[sessionId];
  const immediate = before.immediateSends[sessionId];
  try {
    const result = await ipc.agentInterruptTurn(sessionId);
    if (result?.outcome !== "already_stopped") return;
  } catch (error) {
    const current = useMessageQueueStore.getState();
    if (
      current.activeTurns[sessionId] !== active ||
      current.immediateSends[sessionId] !== immediate ||
      current.dispatching[sessionId]
    )
      return;
    // Older desktop runtimes reported this normal terminal state as a string error.
    const message = error instanceof Error ? error.message : String(error);
    if (message.trim() !== "当前会话没有正在运行的任务") throw error;
  }
  const state = useMessageQueueStore.getState();
  if (
    state.activeTurns[sessionId] !== active ||
    state.immediateSends[sessionId] !== immediate ||
    state.dispatching[sessionId]
  )
    return;
  const chat = useChatStore.getState();
  const lastUser =
    chat.activeSessionId === sessionId
      ? chat.ids
          .map((id) => chat.entities[id])
          .filter(
            (item) => item?.role === "user" && item.sessionId === sessionId,
          )
          .at(-1)
      : undefined;
  const messageId = active?.messageId ?? lastUser?.id;
  const startedAt =
    active?.startedAt ??
    (messageId ? state.timings[messageId]?.startedAt : undefined) ??
    lastUser?.createdAt;
  useMessageQueueStore.setState((current) => ({
    activeTurns: { ...current.activeTurns, [sessionId]: undefined },
    paused: {
      ...current.paused,
      [sessionId]: immediate ? immediate.wasPaused : true,
    },
    handledTerminals: active
      ? { ...current.handledTerminals, [`${sessionId}:${active.taskId}`]: true }
      : current.handledTerminals,
    timings:
      messageId && startedAt != null
        ? {
            ...current.timings,
            [messageId]: {
              startedAt,
              completedAt: Date.now(),
              status: "interrupted",
            },
          }
        : current.timings,
  }));
  useSessionStore.getState().updateSessionStatus(sessionId, "idle");
  useChatStore.setState((current) => ({
    pendingApprovals: current.pendingApprovals.filter(
      (approval) => approval.sessionId !== sessionId,
    ),
    ...(current.activeSessionId === sessionId ? { errorBanner: null } : {}),
  }));
  if (immediate) await useMessageQueueStore.getState().drain(sessionId);
}

function failImmediateSend(
  sessionId: string,
  request: ImmediateSend,
  error: unknown,
) {
  const state = useMessageQueueStore.getState();
  if (
    state.immediateSends[sessionId] !== request ||
    state.dispatching[sessionId]?.id === request.id
  )
    return;
  useMessageQueueStore.setState((current) => ({
    immediateSends: { ...current.immediateSends, [sessionId]: undefined },
    paused: { ...current.paused, [sessionId]: true },
  }));
  if (useChatStore.getState().activeSessionId === sessionId)
    useChatStore
      .getState()
      .setError(error instanceof Error ? error.message : String(error));
}

export const useMessageQueueStore = create<MessageQueueState>((set, get) => ({
  queues: {},
  paused: {},
  dispatching: {},
  activeTurns: {},
  timings: {},
  messageRowKeys: {},
  handledTerminals: {},
  immediateSends: {},

  sendNow: async (sessionId, id) => {
    const state = get();
    const queue = state.queues[sessionId] ?? [];
    const selected = queue.find((item) => item.id === id);
    const dispatchId = state.dispatching[sessionId]?.id;
    const status = sessionStatus(sessionId);
    if (
      !selected ||
      id === dispatchId ||
      state.immediateSends[sessionId] ||
      !status ||
      status === "archived"
    )
      return;
    const inFlight = queue.filter((item) => item.id === dispatchId);
    const request: ImmediateSend = {
      id,
      wasPaused: Boolean(state.paused[sessionId]),
    };
    set((current) => ({
      immediateSends: {
        ...current.immediateSends,
        [sessionId]: request,
      },
      paused: { ...current.paused, [sessionId]: true },
      queues: {
        ...current.queues,
        [sessionId]: [
          ...inFlight,
          selected,
          ...queue.filter((item) => item.id !== id && item.id !== dispatchId),
        ],
      },
    }));
    if (
      dispatchId ||
      state.activeTurns[sessionId] ||
      status === "running" ||
      status === "waiting_approval"
    ) {
      try {
        await requestInterrupt(sessionId);
      } catch (error) {
        failImmediateSend(sessionId, request, error);
      }
    } else {
      await get().drain(sessionId);
    }
  },

  enqueue: (sessionId, input, requestId) => {
    const id = requestId ?? crypto.randomUUID();
    const trimmed = input.prompt.trim();
    const attachments = input.attachments?.length ? input.attachments : undefined;
    if (!trimmed && !attachments) return id;
    set((state) => ({
      paused:
        !state.queues[sessionId]?.length &&
        ["idle", "error"].includes(sessionStatus(sessionId) ?? "")
          ? { ...state.paused, [sessionId]: false }
          : state.paused,
      queues: {
        ...state.queues,
        [sessionId]: [
          ...(state.queues[sessionId] ?? []),
          { ...input, prompt: trimmed, ...(attachments ? { attachments } : {}), id },
        ],
      },
    }));
    void get().drain(sessionId);
    return id;
  },
  edit: (sessionId, id, prompt) => {
    if (
      !prompt.trim() ||
      get().dispatching[sessionId]?.id === id ||
      get().immediateSends[sessionId]?.id === id
    )
      return;
    set((state) => ({
      queues: {
        ...state.queues,
        [sessionId]: (state.queues[sessionId] ?? []).map((item) =>
          item.id === id ? { ...item, prompt: prompt.trim() } : item,
        ),
      },
    }));
  },
  remove: (sessionId, id) => {
    if (
      get().dispatching[sessionId]?.id === id ||
      get().immediateSends[sessionId]?.id === id
    )
      return;
    set((state) => ({
      queues: {
        ...state.queues,
        [sessionId]: (state.queues[sessionId] ?? []).filter(
          (item) => item.id !== id,
        ),
      },
    }));
  },
  pause: (sessionId) =>
    set((state) => ({ paused: { ...state.paused, [sessionId]: true } })),
  stop: async (sessionId) => {
    get().pause(sessionId);
    set((state) => ({
      immediateSends: { ...state.immediateSends, [sessionId]: undefined },
    }));
    await requestInterrupt(sessionId);
  },
  resume: async (sessionId) => {
    set((state) => ({ paused: { ...state.paused, [sessionId]: false } }));
    await get().drain(sessionId);
  },
  drain: async (sessionId) => {
    const state = get();
    const status = sessionStatus(sessionId);
    const immediate = state.immediateSends[sessionId];
    const entry = immediate
      ? state.queues[sessionId]?.find((item) => item.id === immediate.id)
      : state.queues[sessionId]?.[0];
    if (
      !entry ||
      (state.paused[sessionId] && !immediate) ||
      state.dispatching[sessionId] ||
      state.activeTurns[sessionId] ||
      !status ||
      ["running", "waiting_approval", "archived"].includes(status)
    )
      return;
    const startedAt = Date.now();
    const chat = useChatStore.getState();
    const existingMessageIds =
      chat.activeSessionId === sessionId
        ? Object.fromEntries(chat.ids.map((id) => [id, true as const]))
        : undefined;
    set((current) => ({
      paused: immediate
        ? { ...current.paused, [sessionId]: immediate.wasPaused }
        : current.paused,
      dispatching: {
        ...current.dispatching,
        [sessionId]: {
          id: entry.id,
          prompt: entry.prompt,
          attachments: entry.attachments,
          startedAt,
          existingMessageIds,
        },
      },
    }));
    useSessionStore.getState().updateSessionStatus(sessionId, "running");
    if (useChatStore.getState().activeSessionId === sessionId)
      useChatStore.getState().setError(null);
    try {
      const { id: _id, ...input } = entry;
      const response = await ipc.agentSendTurn({ sessionId, ...input });
      useChatStore.getState().appendMessage(response.userMessage);
      const { terminal, stopRequested } = get().dispatching[sessionId] ?? {};
      set((current) => ({
        immediateSends:
          current.immediateSends[sessionId]?.id === entry.id
            ? { ...current.immediateSends, [sessionId]: undefined }
            : current.immediateSends,
        queues: {
          ...current.queues,
          [sessionId]: (current.queues[sessionId] ?? []).filter(
            (item) => item.id !== entry.id,
          ),
        },
        dispatching: { ...current.dispatching, [sessionId]: undefined },
        messageRowKeys: {
          ...current.messageRowKeys,
          [response.userMessage.id]: entry.id,
        },
        activeTurns: {
          ...current.activeTurns,
          [sessionId]: terminal
            ? undefined
            : {
                taskId: response.taskId,
                messageId: response.userMessage.id,
                startedAt,
              },
        },
        timings: {
          ...current.timings,
          [response.userMessage.id]: {
            startedAt,
            ...(terminal
              ? { completedAt: Date.now(), status: terminal.status }
              : {}),
          },
        },
      }));
      if (stopRequested && !terminal) {
        const immediateRequest = get().immediateSends[sessionId];
        try {
          await interruptActiveTurn(sessionId);
        } catch (error) {
          if (immediateRequest)
            failImmediateSend(sessionId, immediateRequest, error);
          else if (useChatStore.getState().activeSessionId === sessionId)
            useChatStore
              .getState()
              .setError(error instanceof Error ? error.message : String(error));
        }
      }
      if (terminal) await get().drain(sessionId);
    } catch (error) {
      set((current) => ({
        immediateSends: { ...current.immediateSends, [sessionId]: undefined },
        dispatching: { ...current.dispatching, [sessionId]: undefined },
        paused: { ...current.paused, [sessionId]: true },
      }));
      useSessionStore.getState().updateSessionStatus(sessionId, "error");
      if (useChatStore.getState().activeSessionId === sessionId)
        useChatStore
          .getState()
          .setError(error instanceof Error ? error.message : String(error));
    }
  },
  handleTaskStatus: async (event) => {
    const { sessionId, taskId, status } = event;
    const key = `${sessionId}:${taskId}`;
    if (get().handledTerminals[key]) return;
    const active = get().activeTurns[sessionId];
    if (active && active.taskId !== taskId) return;
    if (status === "running") {
      useSessionStore.getState().updateSessionStatus(sessionId, "running");
      return;
    }
    useChatStore.setState((state) => ({
      pendingApprovals: state.pendingApprovals.filter(
        (approval) => approval.sessionId !== sessionId,
      ),
    }));
    const dispatch = get().dispatching[sessionId];
    const immediate = get().immediateSends[sessionId];
    set((state) => ({
      immediateSends:
        status === "failed"
          ? { ...state.immediateSends, [sessionId]: undefined }
          : state.immediateSends,
      handledTerminals: { ...state.handledTerminals, [key]: true },
      paused: {
        ...state.paused,
        [sessionId]:
          status === "failed"
            ? true
            : immediate
              ? immediate.wasPaused
              : status === "completed"
                ? Boolean(state.paused[sessionId])
                : true,
      },
      dispatching: dispatch
        ? {
            ...state.dispatching,
            [sessionId]: { ...dispatch, terminal: event },
          }
        : state.dispatching,
      activeTurns: { ...state.activeTurns, [sessionId]: undefined },
      timings: active
        ? {
            ...state.timings,
            [active.messageId]: {
              startedAt: active.startedAt,
              completedAt: Date.now(),
              status,
            },
          }
        : state.timings,
    }));
    useSessionStore
      .getState()
      .updateSessionStatus(sessionId, status === "failed" ? "error" : "idle");
    if (
      event.errorMessage &&
      useChatStore.getState().activeSessionId === sessionId
    )
      useChatStore.getState().setError(event.errorMessage);
    if (
      (status === "completed" || (status === "interrupted" && immediate)) &&
      !dispatch
    )
      await get().drain(sessionId);
  },
}));
