import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import { reasoningText } from "@/lib/messageContent";
import type {
  ApprovalRequestPayload,
  MessageItem,
  SessionTokenUsage,
  StreamDelta,
} from "@/lib/ipc/types";

interface ChatState {
  activeSessionId: string | null;
  ids: string[];
  entities: Record<string, MessageItem>;
  pendingApprovals: ApprovalRequestPayload[];
  tokenUsageBySession: Record<string, SessionTokenUsage>;
  errorBanner: string | null;

  loadSessionMessages: (sessionId: string) => Promise<void>;
  recoverSessionMessages: (sessionId: string) => Promise<void>;
  appendMessage: (item: MessageItem) => void;
  applyStreamBatch: (batch: StreamDelta[]) => void;
  upsertItem: (item: MessageItem) => void;
  addApproval: (req: ApprovalRequestPayload) => void;
  replaceApprovals: (requests: ApprovalRequestPayload[]) => void;
  removeApproval: (approvalId: string) => void;
  updateTokenUsage: (usage: SessionTokenUsage) => void;
  setError: (msg: string | null) => void;
}

let loadVersion = 0;

function mergeSnapshot(item: MessageItem, live?: MessageItem): MessageItem {
  if (item.msgType !== "reasoning" || reasoningText(item.content) || !live || !reasoningText(live.content)) return item;
  return { ...item, content: { ...item.content, text: reasoningText(live.content), orbitReasoningFromStream: true } };
}

export const useChatStore = create<ChatState>((set, get) => ({
  activeSessionId: null,
  ids: [],
  entities: {},
  pendingApprovals: [],
  tokenUsageBySession: {},
  errorBanner: null,

  loadSessionMessages: async (sessionId) => {
    const version = ++loadVersion;
    set({ activeSessionId: sessionId, errorBanner: null, ...(get().activeSessionId !== sessionId ? { ids: [], entities: {} } : {}) });
    if (!hasDaemonRuntime()) {
      return;
    }
    const items = await ipc.sessionGetMessages(sessionId, undefined, 500);
    if (version !== loadVersion || get().activeSessionId !== sessionId) return;
    const ids: string[] = [];
    const entities: Record<string, MessageItem> = {};
    for (const item of items) {
      const key = item.nativeItemId ?? item.id;
      ids.push(key);
      const live = get().entities[key];
      entities[key] = live && item.content.orbitStatus !== "completed" ? live : { ...mergeSnapshot(item, live), id: key };
    }
    for (const key of get().ids) {
      if (!entities[key]) {
        ids.push(key);
        entities[key] = get().entities[key];
      }
    }
    set({ ids, entities });
  },

  recoverSessionMessages: async (sessionId) => {
    if (!hasDaemonRuntime()) return;
    const afterSeq = Object.values(get().entities).reduce(
      (latest, item) =>
        item.sessionId === sessionId ? Math.max(latest, item.seq ?? 0) : latest,
      0,
    );
    const items = await ipc.sessionGetMessages(
      sessionId,
      afterSeq > 0 ? afterSeq : undefined,
      500,
    );
    for (const item of items) get().upsertItem(item);
  },

  appendMessage: (item) =>
    set((state) => {
      if (state.activeSessionId && item.sessionId !== state.activeSessionId) {
        return state;
      }
      if (state.entities[item.id]) {
        return {
          entities: { ...state.entities, [item.id]: item },
        };
      }
      return {
        ids: [...state.ids, item.id],
        entities: { ...state.entities, [item.id]: item },
      };
    }),

  applyStreamBatch: (batch) =>
    set((state) => {
      let changed = false;
      const nextIds = [...state.ids];
      const nextEntities = { ...state.entities };

      for (const delta of batch) {
        if (state.activeSessionId && delta.sessionId !== state.activeSessionId) {
          continue;
        }
        changed = true;
        const existing = nextEntities[delta.itemId];
        const hasFinalSnapshot = existing && (existing.content.orbitStatus === "completed" || existing.content.orbitCompletedAt != null || ["completed", "failed", "declined"].includes(String(existing.content.status)));
        const canAppendReasoning = delta.kind === "reasoning" && existing && (existing.content.orbitReasoningFromStream === true || !reasoningText(existing.content));
        if (hasFinalSnapshot && !canAppendReasoning) continue;
        if (!existing) {
          nextIds.push(delta.itemId);
          nextEntities[delta.itemId] = {
            id: delta.itemId,
            sessionId: delta.sessionId,
            taskId: delta.taskId,
            nativeItemId: delta.itemId,
            seq: nextIds.length,
            role: "assistant",
            msgType: delta.kind === "command_output" ? "command" : delta.kind,
            content: { text: delta.delta, orbitStatus: "running", ...(delta.kind === "reasoning" ? { orbitReasoningFromStream: true } : {}) },
            createdAt: Date.now(),
          };
        } else {
          const prevText =
            typeof existing.content.text === "string"
              ? existing.content.text
              : "";
          nextEntities[delta.itemId] = {
            ...existing,
            content: { ...existing.content, text: prevText + delta.delta, ...(delta.kind === "reasoning" ? { orbitReasoningFromStream: true } : {}) },
          };
        }
      }

      return changed ? { ids: nextIds, entities: nextEntities } : state;
    }),

  upsertItem: (item) =>
    set((state) => {
      if (state.activeSessionId && item.sessionId !== state.activeSessionId) {
        return state;
      }
      const key = item.nativeItemId ?? item.id;
      const exists = Boolean(state.entities[key]);
      return {
        ids: exists ? state.ids : [...state.ids, key],
        entities: {
          ...state.entities,
          [key]: { ...mergeSnapshot(item, state.entities[key]), id: key, createdAt: state.entities[key]?.createdAt ?? item.createdAt },
        },
      };
    }),

  addApproval: (req) =>
    set((state) => ({
      pendingApprovals: [...state.pendingApprovals, req],
    })),

  replaceApprovals: (requests) => set({ pendingApprovals: requests }),

  removeApproval: (approvalId) =>
    set((state) => ({
      pendingApprovals: state.pendingApprovals.filter(
        (a) => a.approvalId !== approvalId,
      ),
    })),

  updateTokenUsage: (usage) =>
    set((state) => ({
      tokenUsageBySession: {
        ...state.tokenUsageBySession,
        [usage.sessionId]: usage,
      },
    })),

  setError: (msg) => set({ errorBanner: msg }),
}));
