import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  getDesktopNative,
  getDesktopTransport,
  hasDesktopBridge as hasDesktopBridgeContract,
  hasNativeDesktop as hasNativeDesktopContract,
  type BackendStatus,
  type EventEnvelope,
  type FileActionName,
} from "./desktop-contract";
import type {
  AppSettings,
  ApprovalDecisionKind,
  ApprovalRequestPayload,
  BotChannelRuntimeState,
  BotChannelUpdateInput,
  BotChannelView,
  BotMessageLogRecord,
  BotSessionBinding,
  CodexBinaryInfo,
  CustomSlashCommand,
  MessageItem,
  InterruptTurnResult,
  Provider,
  ProviderListPayload,
  ProviderModel,
  ProviderTestResult,
  QrCodeStartPayload,
  QrStatusEvent,
  RuntimeInfo,
  RequestRouteDiagnostic,
  Session,
  SessionTitleUpdate,
  SessionTokenUsage,
  StaticServerStatus,
  StaticSiteEntry,
  StreamDelta,
  StructuredFileDiff,
  TaskStatus,
  TurnAttachment,
  WorkingTreeEntry,
  Workspace,
  WorkspaceFileEntry,
} from "./types";

type UnlistenFn = () => void;
type FileAction = "resolve_path" | "read_text" | "save_as" | "reveal" | "vscode" | "choose_app";

type DaemonConnection = { url: string; token: string };

declare global {
  interface Window {
    __ORBIT_DAEMON__?: DaemonConnection;
    __ORBIT_TEST_PICK__?: { directory?: string | null; files?: string[] };
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Electron's preload transport bridge. */
export function hasDesktopBridge(): boolean {
  return hasDesktopBridgeContract();
}

/** Electron's native bridge, or Tauri's native plugins during the transition. */
export function hasNativeDesktop(): boolean {
  return hasNativeDesktopContract();
}

function daemonConnection(): DaemonConnection | null {
  if (typeof window === "undefined") return null;
  const connection = window.__ORBIT_DAEMON__;
  if (!connection?.url || !connection.token) return null;
  return { url: connection.url.replace(/\/+$/, ""), token: connection.token };
}

/** 业务后端是否可用；与是否有原生能力无关。 */
export function hasDaemonRuntime(): boolean {
  return hasDesktopBridge() || daemonConnection() !== null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const bridge = getDesktopTransport();
  if (bridge) {
    return bridge.rpc(cmd, args ?? {}) as Promise<T>;
  }
  const connection = daemonConnection();
  if (!connection) {
    throw new Error("未配置 Orbit 后端连接，请先启动 orbit-daemon。");
  }
  const response = await fetch(`${connection.url}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${connection.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ cmd, args: args ?? {} }),
  });
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: string }
    | null;
  if (!response.ok) {
    throw new Error(body?.error ?? `Orbit 后端请求失败（HTTP ${response.status}）`);
  }
  if (body?.ok !== true) {
    throw new Error(body?.error ?? "Orbit 后端返回了无效响应");
  }
  return body.data as T;
}

// ---- 单一 WebSocket 事件中心 ----

type EventCallback = (payload: unknown) => void;
type RecoveryCallback = () => void;

const eventListeners = new Map<string, Set<EventCallback>>();
const recoveryListeners = new Set<RecoveryCallback>();
let eventSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 200;
let lastSequence = 0;

function hasEventConsumers(): boolean {
  if (recoveryListeners.size > 0) return true;
  for (const listeners of eventListeners.values()) {
    if (listeners.size > 0) return true;
  }
  return false;
}

function notifyRecovery() {
  for (const callback of recoveryListeners) {
    try {
      callback();
    } catch (error) {
      console.error("Orbit 后端状态恢复回调失败", error);
    }
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null || !hasEventConsumers() || !hasDaemonRuntime()) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectEventStream();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 5000);
}

function connectEventStream() {
  const connection = daemonConnection();
  if (!connection || eventSocket || reconnectTimer !== null || !hasEventConsumers()) return;
  let socket: WebSocket;
  try {
    socket = new WebSocket(`${connection.url.replace(/^http/, "ws")}/events`);
  } catch {
    scheduleReconnect();
    return;
  }
  eventSocket = socket;

  socket.onopen = () => {
    socket.send(JSON.stringify({ token: connection.token }));
  };
  socket.onmessage = (message) => {
    if (socket !== eventSocket || typeof message.data !== "string") return;
    let envelope: { event?: string; payload?: unknown; seq?: number };
    try {
      envelope = JSON.parse(message.data) as typeof envelope;
    } catch {
      return;
    }
    const event = envelope.event;
    const sequence = typeof envelope.seq === "number" ? envelope.seq : lastSequence;
    if (event === "stream:ready") {
      reconnectDelay = 200;
      lastSequence = sequence;
      // The first successful connection may follow failed initial HTTP loads.
      notifyRecovery();
      return;
    }
    if (event === "stream:lagged") {
      lastSequence = sequence;
      notifyRecovery();
      return;
    }
    if (!event || typeof sequence !== "number") return;
    if (sequence <= lastSequence) return;
    if (lastSequence > 0 && sequence !== lastSequence + 1) notifyRecovery();
    lastSequence = sequence;
    for (const callback of eventListeners.get(event) ?? []) {
      callback(envelope.payload);
    }
  };
  socket.onerror = () => {
    socket.close();
  };
  socket.onclose = () => {
    if (socket !== eventSocket) return;
    eventSocket = null;
    lastSequence = 0;
    scheduleReconnect();
  };
}

function stopEventStreamIfUnused() {
  if (hasEventConsumers()) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  eventSocket?.close();
  eventSocket = null;
  lastSequence = 0;
  reconnectDelay = 200;
}

// ---- Electron preload 传输：main 持有连接和令牌 ----

let desktopEventUnlisten: UnlistenFn | null = null;
let desktopStatusUnlisten: UnlistenFn | null = null;
let desktopSequence = 0;
let desktopInitialSyncRequested = false;

function requestInitialDesktopSync() {
  if (desktopInitialSyncRequested) return;
  const bridge = getDesktopTransport();
  if (!bridge) return;
  desktopInitialSyncRequested = true;
  // A freshly loaded renderer has no previous sequence; if the shared
  // connection is already ready, load current state once.
  void bridge
    .getBackendStatus()
    .then((status) => {
      if (status === "ready") notifyRecovery();
    })
    .catch(() => {});
}

function ensureDesktopEventStream() {
  const bridge = getDesktopTransport();
  if (!bridge || desktopEventUnlisten) return;
  desktopEventUnlisten = bridge.onEvent((envelope: EventEnvelope) => {
    const sequence =
      typeof envelope.seq === "number" ? envelope.seq : desktopSequence;
    if (envelope.event === "stream:ready") {
      desktopSequence = sequence;
      notifyRecovery();
      return;
    }
    if (envelope.event === "stream:lagged") {
      desktopSequence = sequence;
      notifyRecovery();
      return;
    }
    if (!envelope.event || typeof sequence !== "number") return;
    if (sequence <= desktopSequence) return;
    if (desktopSequence > 0 && sequence !== desktopSequence + 1) {
      notifyRecovery();
    }
    desktopSequence = sequence;
    for (const callback of eventListeners.get(envelope.event) ?? []) {
      callback(envelope.payload);
    }
  });
  desktopStatusUnlisten = bridge.onBackendStatus((status: BackendStatus) => {
    desktopSequence = 0;
    if (status === "ready") notifyRecovery();
  });
  requestInitialDesktopSync();
}

function stopDesktopBridgeIfUnused() {
  if (hasEventConsumers()) return;
  desktopEventUnlisten?.();
  desktopEventUnlisten = null;
  desktopStatusUnlisten?.();
  desktopStatusUnlisten = null;
  desktopSequence = 0;
  desktopInitialSyncRequested = false;
}

function subscribeToEvents() {
  if (getDesktopTransport()) ensureDesktopEventStream();
  else connectEventStream();
}

function unsubscribeFromEvents() {
  if (getDesktopTransport()) stopDesktopBridgeIfUnused();
  else stopEventStreamIfUnused();
}

function onEvent<T>(event: string, callback: (payload: T) => void): Promise<UnlistenFn> {
  if (!hasDaemonRuntime()) return Promise.resolve(() => {});
  let listeners = eventListeners.get(event);
  if (!listeners) {
    listeners = new Set();
    eventListeners.set(event, listeners);
  }
  // 每个订阅使用独立的包装函数：同一个回调被订阅两次时（例如 StrictMode 的双次挂载），
  // 一次退订不应把另一次订阅一起移除。
  const listener: EventCallback = (payload) => callback(payload as T);
  listeners.add(listener);
  subscribeToEvents();
  return Promise.resolve(() => {
    listeners.delete(listener);
    unsubscribeFromEvents();
  });
}

function onBackendRecovered(callback: RecoveryCallback): Promise<UnlistenFn> {
  if (!hasDaemonRuntime()) return Promise.resolve(() => {});
  recoveryListeners.add(callback);
  subscribeToEvents();
  return Promise.resolve(() => {
    recoveryListeners.delete(callback);
    unsubscribeFromEvents();
  });
}

function requireTauriRuntime() {
  if (!isTauriRuntime()) {
    throw new Error("此文件动作仅在 Orbit 桌面应用中可用");
  }
}

async function resolveFile(path: string, workspaceId: string | null): Promise<string> {
  const resolved = await call<string | null>("file_action", {
    path,
    workspaceId,
    action: "resolve_path",
  });
  if (!resolved) throw new Error("无法解析文件路径");
  return resolved;
}

const NATIVE_FILE_ACTIONS: Record<string, FileActionName> = {
  open: "open",
  reveal: "reveal",
  vscode: "vscode",
  choose_app: "choose_app",
  save_as: "save_as",
};

async function fileOpen(path: string, workspaceId: string | null): Promise<void> {
  const native = getDesktopNative();
  if (native) {
    await native.fileAction({ path, workspaceId, action: "open" });
    return;
  }
  requireTauriRuntime();
  await openPath(await resolveFile(path, workspaceId));
}

/** Opens an http(s) URL through the desktop shell, Tauri opener, or a popup. */
export async function openExternalUrl(url: string): Promise<void> {
  const native = getDesktopNative();
  if (native) {
    await native.openExternal(url);
    return;
  }
  if (isTauriRuntime()) {
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Local path for an Electron/Web file; empty when the path is unavailable. */
export function getAttachmentPath(file: File): string {
  const native = getDesktopNative();
  if (native) return native.getPathForFile(file);
  const tauriPath = (file as File & { path?: string }).path;
  if (isTauriRuntime() && tauriPath) return tauriPath;
  // Browser fallback preserves the existing Web behavior.
  return file.name;
}

async function fileAction(
  path: string,
  workspaceId: string | null,
  action: FileAction,
): Promise<string | null> {
  if (action === "resolve_path") return resolveFile(path, workspaceId);
  if (action === "read_text") {
    return call<string | null>("file_action", { path, workspaceId, action });
  }

  const native = getDesktopNative();
  const nativeAction = NATIVE_FILE_ACTIONS[action];
  if (native && nativeAction) {
    return native.fileAction({ path, workspaceId, action: nativeAction });
  }

  requireTauriRuntime();
  const resolved = await resolveFile(path, workspaceId);
  switch (action) {
    case "reveal":
      await revealItemInDir(resolved);
      return null;
    case "vscode": {
      const application = await call<string | null>("file_action", {
        path,
        workspaceId,
        action,
      });
      if (!application) throw new Error("未找到 VS Code");
      await openPath(resolved, application);
      return null;
    }
    case "choose_app": {
      const mac = navigator.userAgent.includes("Mac");
      const windows = navigator.userAgent.includes("Windows");
      const selected = await openDialog({
        title: "选择打开此文件的应用",
        directory: false,
        multiple: false,
        defaultPath: mac ? "/Applications" : undefined,
        filters: mac || windows
          ? [{ name: "应用程序", extensions: [mac ? "app" : "exe"] }]
          : undefined,
      });
      if (typeof selected !== "string") return null;
      await openPath(resolved, selected);
      return null;
    }
    case "save_as": {
      const destination = await saveDialog({ title: "文件另存为", defaultPath: resolved });
      if (!destination) return null;
      return call<string | null>("file_copy", {
        path,
        workspaceId,
        destinationPath: destination,
      });
    }
    default:
      return null;
  }
}

export const ipc = {
  sessionFork: (sessionId: string, messageId: string) =>
    call<Session>("session_fork", { sessionId, messageId }),
  sessionSuggestNextStep: (sessionId: string, context: { role: string; text: string }[]) =>
    call<string | null>("session_suggest_next_step", { sessionId, context }),
  fileOpen,
  fileAction,
  pickDirectory: async (): Promise<string | null> => {
    if (typeof window !== "undefined" && window.__ORBIT_TEST_PICK__) {
      return window.__ORBIT_TEST_PICK__.directory ?? null;
    }
    const native = getDesktopNative();
    if (native) return native.pickDirectory();
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({ directory: true, multiple: false });
    return typeof selected === "string" ? selected : null;
  },
  pickFiles: async (): Promise<string[]> => {
    if (typeof window !== "undefined" && window.__ORBIT_TEST_PICK__) {
      return window.__ORBIT_TEST_PICK__.files ?? [];
    }
    const native = getDesktopNative();
    if (native) return native.pickFiles();
    if (!isTauriRuntime()) return [];
    const selected = await openDialog({ directory: false, multiple: true });
    if (Array.isArray(selected)) {
      return selected.filter((item): item is string => typeof item === "string");
    }
    return typeof selected === "string" ? [selected] : [];
  },
  openExternal: openExternalUrl,
  getAttachmentPath,

  workspaceGitBranch: (workspaceId: string) =>
    call<string | null>("workspace_git_branch", { workspaceId }),
  workspaceList: () => call<Workspace[]>("workspace_list"),
  workspaceAdd: (rootPath: string, name?: string) =>
    call<Workspace>("workspace_add", { rootPath, name }),
  workspaceRename: (id: string, name: string) =>
    call<void>("workspace_rename", { id, name }),
  workspaceRemove: (id: string) => call<void>("workspace_remove", { id }),
  workspaceSearchFiles: (workspaceId: string, query: string, limit = 30) =>
    call<WorkspaceFileEntry[]>("workspace_search_files", { workspaceId, query, limit }),
  slashCommandsList: (workspaceId?: string | null) =>
    call<CustomSlashCommand[]>("slash_commands_list", { workspaceId: workspaceId ?? null }),

  sessionList: (workspaceId: string, includeArchived = false) =>
    call<Session[]>("session_list", { workspaceId, includeArchived }),
  sessionCreate: (params: {
    workspaceId: string;
    title?: string;
    providerId?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
  }) => call<Session>("session_create", params),
  sessionRename: (sessionId: string, title: string) =>
    call<Session>("session_rename", { sessionId, title }),
  sessionArchive: (sessionId: string, archived: boolean) =>
    call<void>("session_archive", { sessionId, archived }),
  sessionDelete: (sessionId: string) => call<void>("session_delete", { sessionId }),
  sessionGetMessages: (sessionId: string, afterSeq?: number, limit = 200) =>
    call<MessageItem[]>("session_get_messages", { sessionId, afterSeq, limit }),

  ccswitchOpen: () => call<void>("ccswitch_open"),
  providerList: () => call<ProviderListPayload>("provider_list"),
  providerRefresh: () => call<ProviderListPayload>("provider_refresh"),
  providerSetDefault: (providerId: string | null) =>
    call<AppSettings>("provider_set_default", { providerId }),
  providerTest: (providerId: string) =>
    call<ProviderTestResult>("provider_test", { providerId }),
  providerListModels: (providerId: string | null) =>
    call<ProviderModel[]>("provider_list_models", { providerId }),

  agentSendTurn: (input: {
    sessionId: string;
    prompt: string;
    providerId?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    approvalPolicy?: string | null;
    attachments?: TurnAttachment[];
  }) =>
    call<{ taskId: string; runtimeId: string; userMessage: MessageItem }>(
      "agent_send_turn",
      { input },
    ),
  agentInterruptTurn: (sessionId: string) =>
    call<InterruptTurnResult | void>("agent_interrupt_turn", { sessionId }),
  agentRespondApproval: (
    runtimeId: string,
    approvalId: string,
    decision: ApprovalDecisionKind,
  ) => call<void>("agent_respond_approval", { runtimeId, approvalId, decision }),
  approvalListPending: () => call<ApprovalRequestPayload[]>("approval_list_pending"),
  runtimeList: () => call<RuntimeInfo[]>("runtime_list"),
  requestRouteList: (sessionId: string | null) =>
    call<RequestRouteDiagnostic[]>("request_route_list", { sessionId }),
  runtimeStop: (runtimeId: string) => call<void>("runtime_stop", { runtimeId }),

  diffWorkspaceStatus: (workspaceId: string) =>
    call<WorkingTreeEntry[]>("diff_workspace_status", { workspaceId }),
  diffGetFileHunks: (workspaceId: string, relPath: string) =>
    call<StructuredFileDiff>("diff_get_file_hunks", { workspaceId, relPath }),

  settingsGet: () => call<AppSettings>("settings_get"),
  settingsUpdate: (settings: AppSettings) =>
    call<AppSettings>("settings_update", { settings }),
  codexDetect: (customPath?: string | null) =>
    call<CodexBinaryInfo>("codex_detect", { customPath }),

  staticServerStatus: () => call<StaticServerStatus>("static_server_status"),
  staticServerRestart: () => call<StaticServerStatus>("static_server_restart"),
  staticSiteList: () => call<StaticSiteEntry[]>("static_site_list"),
  staticSitePublishPath: (path: string, workspaceId: string | null) =>
    call<StaticSiteEntry>("static_site_publish_path", { path, workspaceId }),
  staticSiteDelete: (slug: string) => call<void>("static_site_delete", { slug }),
  staticSiteClear: () => call<number>("static_site_clear"),

  botChannelList: () => call<BotChannelView[]>("bot_channel_list"),
  botWechatQrStart: (channelId?: string, baseUrl?: string) =>
    call<QrCodeStartPayload>("bot_wechat_qr_start", {
      channelId: channelId ?? null,
      baseUrl: baseUrl ?? null,
    }),
  botWechatQrCancel: () => call<void>("bot_wechat_qr_cancel"),
  botChannelUpdate: (input: BotChannelUpdateInput) =>
    call<BotChannelView>("bot_channel_update", { input }),
  botChannelConnect: (channelId: string) =>
    call<BotChannelView>("bot_channel_connect", { channelId }),
  botChannelDisconnect: (channelId: string) =>
    call<BotChannelView>("bot_channel_disconnect", { channelId }),
  botChannelUnbind: (channelId: string) =>
    call<BotChannelView>("bot_channel_unbind", { channelId }),
  botMessageLogs: (channelId: string, limit = 50) =>
    call<BotMessageLogRecord[]>("bot_message_logs", { channelId, limit }),
  botBindingsList: () => call<BotSessionBinding[]>("bot_bindings_list"),

  onBackendRecovered,
  getBackendStatus: async (): Promise<BackendStatus> => {
    const bridge = getDesktopTransport();
    if (bridge) return bridge.getBackendStatus();
    return daemonConnection() ? "ready" : "failed";
  },
  getBackendError: async (): Promise<string | null> => {
    const bridge = getDesktopTransport();
    return bridge?.getBackendError?.() ?? null;
  },
  retryBackend: async (): Promise<void> => {
    await getDesktopTransport()?.retryBackend?.();
  },
  onBackendStatusChanged: (cb: (status: BackendStatus) => void): Promise<UnlistenFn> => {
    const bridge = getDesktopTransport();
    if (!bridge) return Promise.resolve(() => {});
    return Promise.resolve(bridge.onBackendStatus(cb));
  },
  onSessionTitleUpdated: (cb: (payload: SessionTitleUpdate) => void) =>
    onEvent<SessionTitleUpdate>("session:title_updated", cb),
  onStreamBatch: (cb: (batch: StreamDelta[]) => void) =>
    onEvent<StreamDelta[]>("agent:stream_batch", cb),
  onItemUpsert: (cb: (item: MessageItem) => void) =>
    onEvent<MessageItem>("agent:item_upsert", cb),
  onApprovalRequested: (cb: (req: ApprovalRequestPayload) => void) =>
    onEvent<ApprovalRequestPayload>("agent:approval_requested", cb),
  onTokenUsageUpdated: (cb: (usage: SessionTokenUsage) => void) =>
    onEvent<SessionTokenUsage>("agent:token_usage_updated", cb),
  onTaskStatusChanged: (
    cb: (payload: {
      sessionId: string;
      taskId: string;
      status: TaskStatus;
      errorMessage: string | null;
    }) => void,
  ) => onEvent("task:status_changed", cb),
  onProviderRefreshed: (
    cb: (payload: {
      providers: Provider[];
      ccswitchDetected: boolean;
      defaultProviderId?: string | null;
    }) => void,
  ) => onEvent("provider:config_refreshed", cb),
  onStaticServerStatusChanged: (cb: (status: StaticServerStatus) => void) =>
    onEvent<StaticServerStatus>("static_server:status_changed", cb),
  onApprovalResolved: (cb: (payload: { sessionId?: string; approvalId: string }) => void) =>
    onEvent("agent:approval_resolved", cb),
  onSessionChanged: (
    cb: (payload: { workspaceId: string; deletedSessionId?: string }) => void,
  ) => onEvent("session:changed", cb),
  onSessionSelected: (cb: (session: Session) => void) => onEvent("session:selected", cb),
  onSessionCreated: (cb: (session: Session) => void) => onEvent("session:created", cb),
  onBotStatusChanged: (cb: (state: BotChannelRuntimeState) => void) =>
    onEvent<BotChannelRuntimeState>("bot:status_changed", cb),
  onBotQrStatusChanged: (cb: (event: QrStatusEvent) => void) =>
    onEvent<QrStatusEvent>("bot:qr_status_changed", cb),
  onBotActivity: (cb: (event: { channelId: string; direction: string }) => void) =>
    onEvent("bot:activity", cb),
  onBotBindingsChanged: (cb: () => void) =>
    onEvent<void>("bot:bindings_changed", () => cb()),
};
