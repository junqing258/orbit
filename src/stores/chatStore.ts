import { create } from "zustand";
import { ipc, isTauriRuntime } from "@/lib/ipc/client";
import type {
  ApprovalRequestPayload,
  MessageItem,
  StreamDelta,
} from "@/lib/ipc/types";

interface ChatState {
  activeSessionId: string | null;
  ids: string[];
  entities: Record<string, MessageItem>;
  pendingApprovals: ApprovalRequestPayload[];
  errorBanner: string | null;

  loadSessionMessages: (sessionId: string) => Promise<void>;
  appendMessage: (item: MessageItem) => void;
  applyStreamBatch: (batch: StreamDelta[]) => void;
  upsertItem: (item: MessageItem) => void;
  addApproval: (req: ApprovalRequestPayload) => void;
  removeApproval: (approvalId: string) => void;
  setError: (msg: string | null) => void;
}

let loadVersion = 0;

export const useChatStore = create<ChatState>((set, get) => ({
  activeSessionId: null,
  ids: [],
  entities: {},
  pendingApprovals: [],
  errorBanner: null,

  loadSessionMessages: async (sessionId) => {
    const version = ++loadVersion;
    set({ activeSessionId: sessionId, errorBanner: null });
    if (!isTauriRuntime()) {
      set({ ids: [], entities: {} });
      return;
    }
    const items = await ipc.sessionGetMessages(sessionId, undefined, 500);
    if (version !== loadVersion || get().activeSessionId !== sessionId) return;
    const ids: string[] = [];
    const entities: Record<string, MessageItem> = {};
    for (const item of items) {
      ids.push(item.id);
      entities[item.id] = item;
    }
    set({ ids, entities });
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
        if (existing && (existing.content.orbitStatus === "completed" || existing.content.orbitCompletedAt != null || ["completed", "failed", "declined"].includes(String(existing.content.status)))) continue;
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
            content: { text: delta.delta, orbitStatus: "running" },
            createdAt: Date.now(),
          };
        } else {
          const prevText =
            typeof existing.content.text === "string"
              ? existing.content.text
              : "";
          nextEntities[delta.itemId] = {
            ...existing,
            content: { ...existing.content, text: prevText + delta.delta },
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
          [key]: { ...item, id: key, createdAt: state.entities[key]?.createdAt ?? item.createdAt },
        },
      };
    }),

  addApproval: (req) =>
    set((state) => ({
      pendingApprovals: [...state.pendingApprovals, req],
    })),

  removeApproval: (approvalId) =>
    set((state) => ({
      pendingApprovals: state.pendingApprovals.filter(
        (a) => a.approvalId !== approvalId,
      ),
    })),

  setError: (msg) => set({ errorBanner: msg }),
}));
