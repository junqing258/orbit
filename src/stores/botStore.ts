import { create } from "zustand";
import { ipc, hasDaemonRuntime } from "@/lib/ipc/client";
import type {
  BotChannelRuntimeState,
  BotChannelUpdateInput,
  BotChannelView,
  BotMessageLogRecord,
  BotSessionBinding,
  QrCodeStartPayload,
  QrStatusEvent,
} from "@/lib/ipc/types";

interface BotState {
  channels: BotChannelView[];
  bindings: BotSessionBinding[];
  logsByChannel: Record<string, BotMessageLogRecord[]>;
  qrLogin: QrCodeStartPayload | null;
  qrStatus: QrStatusEvent | null;
  loading: boolean;
  error: string | null;

  loadChannels: () => Promise<void>;
  loadBindings: () => Promise<void>;
  loadLogs: (channelId: string) => Promise<void>;
  startWechatQr: (channelId?: string, baseUrl?: string) => Promise<void>;
  cancelWechatQr: () => Promise<void>;
  updateChannel: (input: BotChannelUpdateInput) => Promise<BotChannelView | null>;
  connectChannel: (channelId: string) => Promise<void>;
  disconnectChannel: (channelId: string) => Promise<void>;
  unbindChannel: (channelId: string) => Promise<void>;
  applyRuntimeState: (state: BotChannelRuntimeState) => void;
  applyQrStatus: (event: QrStatusEvent) => void;
  clearError: () => void;
}

export const useBotStore = create<BotState>((set, get) => ({
  channels: [],
  bindings: [],
  logsByChannel: {},
  qrLogin: null,
  qrStatus: null,
  loading: false,
  error: null,

  loadChannels: async () => {
    if (!hasDaemonRuntime()) return;
    set({ loading: true });
    try {
      const channels = await ipc.botChannelList();
      set({ channels, loading: false, error: null });
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  loadBindings: async () => {
    if (!hasDaemonRuntime()) return;
    try {
      const bindings = await ipc.botBindingsList();
      set({ bindings });
    } catch {
      // Non-fatal: sidebar badge simply stays hidden.
    }
  },

  loadLogs: async (channelId) => {
    if (!hasDaemonRuntime()) return;
    try {
      const logs = await ipc.botMessageLogs(channelId, 40);
      set((state) => ({
        logsByChannel: {
          ...state.logsByChannel,
          [channelId]: logs,
        },
      }));
    } catch {
      // Ignore transient log load errors.
    }
  },

  startWechatQr: async (channelId, baseUrl) => {
    set({ error: null, qrStatus: null });
    try {
      const payload = await ipc.botWechatQrStart(channelId, baseUrl);
      set({
        qrLogin: payload,
        qrStatus: {
          loginSessionId: payload.loginSessionId,
          channelId: payload.channelId,
          phase: "wait",
          message: "请使用手机微信扫描二维码",
        },
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  cancelWechatQr: async () => {
    try {
      if (hasDaemonRuntime()) {
        await ipc.botWechatQrCancel();
      }
    } finally {
      set({ qrLogin: null, qrStatus: null });
    }
  },

  updateChannel: async (input) => {
    set({ error: null });
    try {
      const updated = await ipc.botChannelUpdate(input);
      set((state) => ({
        channels: state.channels.map((ch) =>
          ch.id === updated.id ? updated : ch,
        ),
      }));
      return updated;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  connectChannel: async (channelId) => {
    set({ error: null });
    try {
      const updated = await ipc.botChannelConnect(channelId);
      set((state) => ({
        channels: state.channels.map((ch) =>
          ch.id === updated.id ? updated : ch,
        ),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  disconnectChannel: async (channelId) => {
    set({ error: null });
    try {
      const updated = await ipc.botChannelDisconnect(channelId);
      set((state) => ({
        channels: state.channels.map((ch) =>
          ch.id === updated.id ? updated : ch,
        ),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  unbindChannel: async (channelId) => {
    set({ error: null });
    try {
      const updated = await ipc.botChannelUnbind(channelId);
      set((state) => ({
        channels: state.channels.map((ch) =>
          ch.id === updated.id ? updated : ch,
        ),
        bindings: state.bindings.filter((b) => b.channelId !== channelId),
        qrLogin: null,
        qrStatus: null,
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  applyRuntimeState: (rt) =>
    set((state) => ({
      channels: state.channels.map((ch) =>
        ch.id === rt.channelId
          ? {
              ...ch,
              status: rt.status,
              lastError: rt.lastError,
              lastActiveAt: rt.lastActiveAt,
            }
          : ch,
      ),
    })),

  applyQrStatus: (event) => {
    set({ qrStatus: event });
    if (event.phase === "confirmed") {
      set({ qrLogin: null });
      void get().loadChannels();
      void get().loadBindings();
    } else if (event.phase === "cancelled") {
      set({ qrLogin: null });
    }
  },

  clearError: () => set({ error: null }),
}));
