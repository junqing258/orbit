import { create } from "zustand";
import { ipc } from "@/lib/ipc/client";
import type { TaskStatus } from "@/lib/ipc/types";
import { useChatStore } from "./chatStore";
import { useSessionStore } from "./sessionStore";

export interface QueuedMessage {
  id: string;
  prompt: string;
  providerId: string | null;
  model: string;
  reasoningEffort: string;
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
interface Dispatch {
  id: string;
  startedAt: number;
  terminal?: TaskStatusEvent;
}
interface ActiveTurn { messageId: string; taskId: string; startedAt: number }
interface MessageQueueState {
  queues: Record<string, QueuedMessage[]>;
  paused: Record<string, boolean>;
  dispatching: Record<string, Dispatch | undefined>;
  activeTurns: Record<string, ActiveTurn | undefined>;
  timings: Record<string, TurnTiming>;
  handledTerminals: Record<string, boolean>;
  enqueue: (sessionId: string, input: Omit<QueuedMessage, "id">) => string;
  edit: (sessionId: string, id: string, prompt: string) => void;
  remove: (sessionId: string, id: string) => void;
  pause: (sessionId: string) => void;
  resume: (sessionId: string) => Promise<void>;
  drain: (sessionId: string) => Promise<void>;
  handleTaskStatus: (event: TaskStatusEvent) => Promise<void>;
}

function sessionStatus(sessionId: string) {
  return Object.values(useSessionStore.getState().sessionsByWorkspace).flat().find(session => session.id === sessionId)?.status;
}

export const useMessageQueueStore = create<MessageQueueState>((set, get) => ({
  queues: {}, paused: {}, dispatching: {}, activeTurns: {}, timings: {}, handledTerminals: {},

  enqueue: (sessionId, input) => {
    const id = crypto.randomUUID();
    if (!input.prompt.trim()) return id;
    set(state => ({ queues: { ...state.queues, [sessionId]: [...(state.queues[sessionId] ?? []), { ...input, prompt: input.prompt.trim(), id }] } }));
    void get().drain(sessionId);
    return id;
  },
  edit: (sessionId, id, prompt) => {
    if (!prompt.trim() || get().dispatching[sessionId]?.id === id) return;
    set(state => ({ queues: { ...state.queues, [sessionId]: (state.queues[sessionId] ?? []).map(item => item.id === id ? { ...item, prompt: prompt.trim() } : item) } }));
  },
  remove: (sessionId, id) => {
    if (get().dispatching[sessionId]?.id === id) return;
    set(state => ({ queues: { ...state.queues, [sessionId]: (state.queues[sessionId] ?? []).filter(item => item.id !== id) } }));
  },
  pause: sessionId => set(state => ({ paused: { ...state.paused, [sessionId]: true } })),
  resume: async sessionId => {
    set(state => ({ paused: { ...state.paused, [sessionId]: false } }));
    await get().drain(sessionId);
  },
  drain: async sessionId => {
    const state = get();
    const status = sessionStatus(sessionId);
    const entry = state.queues[sessionId]?.[0];
    if (!entry || state.paused[sessionId] || state.dispatching[sessionId] || state.activeTurns[sessionId] || !status || ["running", "waiting_approval", "archived"].includes(status)) return;
    const startedAt = Date.now();
    set(current => ({ dispatching: { ...current.dispatching, [sessionId]: { id: entry.id, startedAt } } }));
    useSessionStore.getState().updateSessionStatus(sessionId, "running");
    if (useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setError(null);
    try {
      const { id: _id, ...input } = entry;
      const response = await ipc.agentSendTurn({ sessionId, ...input });
      useChatStore.getState().appendMessage(response.userMessage);
      const terminal = get().dispatching[sessionId]?.terminal;
      set(current => ({
        queues: { ...current.queues, [sessionId]: (current.queues[sessionId] ?? []).filter(item => item.id !== entry.id) },
        dispatching: { ...current.dispatching, [sessionId]: undefined },
        activeTurns: { ...current.activeTurns, [sessionId]: terminal ? undefined : { taskId: response.taskId, messageId: response.userMessage.id, startedAt } },
        timings: { ...current.timings, [response.userMessage.id]: { startedAt, ...(terminal ? { completedAt: Date.now(), status: terminal.status } : {}) } },
      }));
      if (terminal) await get().drain(sessionId);
    } catch (error) {
      set(current => ({ dispatching: { ...current.dispatching, [sessionId]: undefined }, paused: { ...current.paused, [sessionId]: true } }));
      useSessionStore.getState().updateSessionStatus(sessionId, "error");
      if (useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setError(error instanceof Error ? error.message : String(error));
    }
  },
  handleTaskStatus: async event => {
    const { sessionId, taskId, status } = event;
    const key = `${sessionId}:${taskId}`;
    if (get().handledTerminals[key]) return;
    const active = get().activeTurns[sessionId];
    if (active && active.taskId !== taskId) return;
    if (status === "running") {
      useSessionStore.getState().updateSessionStatus(sessionId, "running");
      return;
    }
    const dispatch = get().dispatching[sessionId];
    set(state => ({
      handledTerminals: { ...state.handledTerminals, [key]: true },
      paused: { ...state.paused, [sessionId]: status === "completed" ? Boolean(state.paused[sessionId]) : true },
      dispatching: dispatch ? { ...state.dispatching, [sessionId]: { ...dispatch, terminal: event } } : state.dispatching,
      activeTurns: { ...state.activeTurns, [sessionId]: undefined },
      timings: active ? { ...state.timings, [active.messageId]: { startedAt: active.startedAt, completedAt: Date.now(), status } } : state.timings,
    }));
    useSessionStore.getState().updateSessionStatus(sessionId, status === "failed" ? "error" : "idle");
    if (event.errorMessage && useChatStore.getState().activeSessionId === sessionId) useChatStore.getState().setError(event.errorMessage);
    if (status === "completed" && !dispatch) await get().drain(sessionId);
  },
}));
