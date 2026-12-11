import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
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

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window
  );
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error("当前在纯浏览器预览模式，请通过 `pnpm tauri:dev` 启动完整桌面能力。");
  }
  // TEMP-STEP2: 业务命令统一接收 `args`，两个原生命令仍保留原参数形状。
  const payload = cmd === "file_open" || cmd === "file_action" ? args : { args: args ?? {} };
  return invoke<T>(cmd, payload);
}

export const ipc = {
  sessionFork: (sessionId: string, messageId: string) =>
    call<Session>("session_fork", { sessionId, messageId }),
  sessionSuggestNextStep: (sessionId: string, context: { role: string; text: string }[]) =>
    call<string | null>("session_suggest_next_step", { sessionId, context }),
  fileOpen: (path: string, workspaceId: string | null) =>
    call<void>("file_open", { path, workspaceId }),
  fileAction: (path: string, workspaceId: string | null, action: "resolve_path" | "read_text" | "save_as" | "reveal" | "vscode" | "choose_app") =>
    call<string | null>("file_action", { path, workspaceId, action }),
  pickDirectory: async (): Promise<string | null> => {
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({ directory: true, multiple: false });
    return typeof selected === "string" ? selected : null;
  },
  pickFiles: async (): Promise<string[]> => {
    if (!isTauriRuntime()) return [];
    const selected = await openDialog({ directory: false, multiple: true });
    if (Array.isArray(selected)) {
      return selected.filter((item): item is string => typeof item === "string");
    }
    return typeof selected === "string" ? [selected] : [];
  },

  workspaceGitBranch: (workspaceId: string) =>
    call<string | null>("workspace_git_branch", { workspaceId }),

  // Workspaces
  workspaceList: () => call<Workspace[]>("workspace_list"),
  workspaceAdd: (rootPath: string, name?: string) =>
    call<Workspace>("workspace_add", { rootPath, name }),
  workspaceRename: (id: string, name: string) =>
    call<void>("workspace_rename", { id, name }),
  workspaceRemove: (id: string) => call<void>("workspace_remove", { id }),
  workspaceSearchFiles: (workspaceId: string, query: string, limit = 30) =>
    call<WorkspaceFileEntry[]>("workspace_search_files", {
      workspaceId,
      query,
      limit,
    }),
  slashCommandsList: (workspaceId?: string | null) =>
    call<CustomSlashCommand[]>("slash_commands_list", {
      workspaceId: workspaceId ?? null,
    }),

  // Sessions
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
  sessionDelete: (sessionId: string) =>
    call<void>("session_delete", { sessionId }),
  sessionGetMessages: (sessionId: string, afterSeq?: number, limit = 200) =>
    call<MessageItem[]>("session_get_messages", { sessionId, afterSeq, limit }),

  // Providers
  ccswitchOpen: () => call<void>("ccswitch_open"),
  providerList: () => call<ProviderListPayload>("provider_list"),
  providerRefresh: () => call<ProviderListPayload>("provider_refresh"),
  providerSetDefault: (providerId: string | null) =>
    call<AppSettings>("provider_set_default", { providerId }),
  providerTest: (providerId: string) =>
    call<ProviderTestResult>("provider_test", { providerId }),
  providerListModels: (providerId: string | null) =>
    call<ProviderModel[]>("provider_list_models", { providerId }),

  // Agent & Runtime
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
  runtimeList: () => call<RuntimeInfo[]>("runtime_list"),
  requestRouteList: (sessionId: string | null) =>
    call<RequestRouteDiagnostic[]>("request_route_list", { sessionId }),
  runtimeStop: (runtimeId: string) => call<void>("runtime_stop", { runtimeId }),

  // Git & Diff
  diffWorkspaceStatus: (workspaceId: string) =>
    call<WorkingTreeEntry[]>("diff_workspace_status", { workspaceId }),
  diffGetFileHunks: (workspaceId: string, relPath: string) =>
    call<StructuredFileDiff>("diff_get_file_hunks", { workspaceId, relPath }),

  // Settings & Codex detection
  settingsGet: () => call<AppSettings>("settings_get"),
  settingsUpdate: (settings: AppSettings) =>
    call<AppSettings>("settings_update", { settings }),
  codexDetect: (customPath?: string | null) =>
    call<CodexBinaryInfo>("codex_detect", { customPath }),

  // Built-in Static HTTP Preview Server
  staticServerStatus: () => call<StaticServerStatus>("static_server_status"),
  staticServerRestart: () => call<StaticServerStatus>("static_server_restart"),
  staticSiteList: () => call<StaticSiteEntry[]>("static_site_list"),
  staticSitePublishPath: (path: string, workspaceId: string | null) =>
    call<StaticSiteEntry>("static_site_publish_path", { path, workspaceId }),
  staticSiteDelete: (slug: string) =>
    call<void>("static_site_delete", { slug }),
  staticSiteClear: () => call<number>("static_site_clear"),

  // External IM Bot Gateway (WeChat iLink & extensible channels)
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

  // Event subscriptions
  onSessionTitleUpdated: (cb: (payload: SessionTitleUpdate) => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<SessionTitleUpdate>("session:title_updated", (event) => cb(event.payload))
      : Promise.resolve(() => {}),
  onStreamBatch: (cb: (batch: StreamDelta[]) => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<StreamDelta[]>("agent:stream_batch", (e) => cb(e.payload))
      : Promise.resolve(() => {}),
  onItemUpsert: (cb: (item: MessageItem) => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<MessageItem>("agent:item_upsert", (e) => cb(e.payload))
      : Promise.resolve(() => {}),
  onApprovalRequested: (
    cb: (req: ApprovalRequestPayload) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<ApprovalRequestPayload>("agent:approval_requested", (e) =>
          cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onTokenUsageUpdated: (
    cb: (usage: SessionTokenUsage) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<SessionTokenUsage>("agent:token_usage_updated", (e) =>
          cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onTaskStatusChanged: (
    cb: (payload: {
      sessionId: string;
      taskId: string;
      status: TaskStatus;
      errorMessage: string | null;
    }) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen("task:status_changed", (e) =>
          cb(
            e.payload as {
              sessionId: string;
              taskId: string;
              status: TaskStatus;
              errorMessage: string | null;
            },
          ),
        )
      : Promise.resolve(() => {}),
  onProviderRefreshed: (
    cb: (payload: { providers: Provider[]; ccswitchDetected: boolean }) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen("provider:config_refreshed", (e) =>
          cb(e.payload as { providers: Provider[]; ccswitchDetected: boolean }),
        )
      : Promise.resolve(() => {}),
  onStaticServerStatusChanged: (
    cb: (status: StaticServerStatus) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<StaticServerStatus>("static_server:status_changed", (e) =>
          cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onApprovalResolved: (
    cb: (payload: { sessionId?: string; approvalId: string }) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<{ sessionId?: string; approvalId: string }>(
          "agent:approval_resolved",
          (e) => cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onSessionChanged: (cb: (payload: { workspaceId: string; deletedSessionId?: string }) => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<{ workspaceId: string; deletedSessionId?: string }>("session:changed", (e) => cb(e.payload))
      : Promise.resolve(() => {}),
  onSessionSelected: (cb: (session: Session) => void): Promise<UnlistenFn> =>
    isTauriRuntime() ? listen<Session>("session:selected", e => cb(e.payload)) : Promise.resolve(() => {}),
  onSessionCreated: (cb: (session: Session) => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<Session>("session:created", (e) => cb(e.payload))
      : Promise.resolve(() => {}),
  onBotStatusChanged: (
    cb: (state: BotChannelRuntimeState) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<BotChannelRuntimeState>("bot:status_changed", (e) =>
          cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onBotQrStatusChanged: (
    cb: (event: QrStatusEvent) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<QrStatusEvent>("bot:qr_status_changed", (e) => cb(e.payload))
      : Promise.resolve(() => {}),
  onBotActivity: (
    cb: (event: { channelId: string; direction: string }) => void,
  ): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen<{ channelId: string; direction: string }>("bot:activity", (e) =>
          cb(e.payload),
        )
      : Promise.resolve(() => {}),
  onBotBindingsChanged: (cb: () => void): Promise<UnlistenFn> =>
    isTauriRuntime()
      ? listen("bot:bindings_changed", () => cb())
      : Promise.resolve(() => {}),
};
