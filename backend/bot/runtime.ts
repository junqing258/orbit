import path from "node:path";

import type {
  ApprovalDecisionKind,
  BotChannelRecord,
  Provider,
  BotChannelView,
  BotSessionBinding,
  ProviderModel,
  Session,
  SessionStatus,
  StaticSiteEntry,
  WeChatChannelSettings,
} from "../types";
import { defaultWeChatChannelSettings } from "../types";
import { BotError } from "./errors";
import { extractTaskReplyText } from "./formatter";
import type { ActiveBotTask, BotGateway, QueuedBotPrompt } from "./gateway";
import {
  loadDefaultEnvCodexModels,
} from "../providers/ccswitch";
import { fetchProviderModels } from "../providers/test-conn";
import { type AppState } from "../state";
import { sendTurn, respondApproval } from "../agent-service";
import { listGitStatus } from "../workspace/git";
import { errorMessage, now, redactSecrets, truncateChars, uuid } from "../util";

export const DEFAULT_WECHAT_CHANNEL_ID = "wechat-default";

export function mapErr(error: unknown): string {
  return redactSecrets(errorMessage(error));
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function parseWechatSettings(channel: BotChannelRecord): WeChatChannelSettings {
  const defaults = defaultWeChatChannelSettings();
  if (!channel.config || typeof channel.config !== "object" || Array.isArray(channel.config)) {
    return defaults;
  }
  const config = channel.config as Record<string, unknown>;
  return {
    baseUrl:
      typeof config.baseUrl === "string" && config.baseUrl.trim().length > 0
        ? config.baseUrl
        : defaults.baseUrl,
    getUpdatesBuf:
      typeof config.getUpdatesBuf === "string" ? config.getUpdatesBuf : "",
    providerId: optionalString(config.providerId),
    model: optionalString(config.model),
    sendAck: boolOr(config.sendAck, defaults.sendAck),
    forwardApprovals: boolOr(config.forwardApprovals, defaults.forwardApprovals),
    includePreviewLinks: boolOr(
      config.includePreviewLinks,
      defaults.includePreviewLinks,
    ),
    syncDesktopTurns: boolOr(config.syncDesktopTurns, defaults.syncDesktopTurns),
    notifyOtherSessions: boolOr(
      config.notifyOtherSessions,
      defaults.notifyOtherSessions,
    ),
    autoConnect: boolOr(config.autoConnect, defaults.autoConnect),
  };
}

export function resolveChannelToken(
  state: AppState,
  channel: BotChannelRecord,
): string | null {
  if (!channel.credentialRef) return null;
  try {
    const secret = state.credentials.getSecret(channel.credentialRef);
    return secret && secret.trim().length > 0 ? secret : null;
  } catch {
    return null;
  }
}

export function ensureDefaultWechatChannel(db: import("../storage/db").OrbitDb): BotChannelRecord {
  const existing = db.getBotChannel(DEFAULT_WECHAT_CHANNEL_ID);
  if (existing) return existing;
  const defaultWorkspace = db.listWorkspaces()[0]?.id ?? null;
  const timestamp = now();
  const record: BotChannelRecord = {
    id: DEFAULT_WECHAT_CHANNEL_ID,
    channelType: "wechat_ilink",
    name: "微信 Bot（iLink）",
    enabled: false,
    credentialRef: null,
    accountId: null,
    ownerPeerId: null,
    defaultWorkspaceId: defaultWorkspace,
    allowedPeers: [],
    config: defaultWeChatChannelSettings(),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.upsertBotChannel(record);
  return record;
}

export function buildChannelView(state: AppState, channel: BotChannelRecord): BotChannelView {
  const gateway = state.botGateway as BotGateway;
  const hasCredential = resolveChannelToken(state, channel) !== null;
  const runtime = gateway.getRuntimeState(channel, hasCredential);
  return {
    id: channel.id,
    channelType: channel.channelType as BotChannelView["channelType"],
    name: channel.name,
    enabled: channel.enabled,
    hasCredential,
    accountId: channel.accountId,
    ownerPeerId: channel.ownerPeerId,
    defaultWorkspaceId: channel.defaultWorkspaceId,
    allowedPeers: channel.allowedPeers,
    settings: parseWechatSettings(channel),
    status: runtime.status,
    lastError: runtime.lastError,
    lastActiveAt: runtime.lastActiveAt,
    updatedAt: channel.updatedAt,
  };
}

export interface SessionLiveSnapshot {
  workspaceId: string;
  workspaceName: string;
  session: Session;
  liveStatus: SessionStatus;
  pendingApprovals: string[];
}

export function statusBadge(status: SessionStatus): string {
  switch (status) {
    case "running":
      return "🔄";
    case "waiting_approval":
      return "⚠️";
    case "error":
      return "❌";
    case "idle":
      return "⚪";
    case "archived":
      return "📦";
  }
}

export function statusLabel(status: SessionStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "waiting_approval":
      return "待审批";
    case "error":
      return "异常";
    case "idle":
      return "空闲";
    case "archived":
      return "已归档";
  }
}

export function collectAllSessionSnapshots(state: AppState): SessionLiveSnapshot[] {
  const snapshots: SessionLiveSnapshot[] = [];
  for (const workspace of state.db.listWorkspaces()) {
    for (const session of state.db.listSessions(workspace.id, false)) {
      const pending = state.pendingApprovalsBySession.get(session.id) ?? [];
      const liveStatus: SessionStatus = pending.length > 0
        ? "waiting_approval"
        : state.activeTasksBySession.has(session.id)
          ? "running"
          : session.status;
      snapshots.push({
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        session,
        liveStatus,
        pendingApprovals: pending.map((request) => request.summary),
      });
    }
  }
  snapshots.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
  return snapshots;
}

export function resolveWorkspaceTarget(
  workspaces: Array<{ id: string; name: string }>,
  target: string,
): { id: string; name: string } | null {
  const trimmed = target.trim();
  if (/^\d+$/u.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (index >= 0 && index < workspaces.length) return workspaces[index];
  }
  const query = trimmed.toLowerCase();
  if (!query) return null;
  const byId = workspaces.find((workspace) => workspace.id.toLowerCase() === query);
  if (byId) return byId;
  const exact = workspaces.filter((workspace) => workspace.name.toLowerCase() === query);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : null;
  const partial = workspaces.filter((workspace) => workspace.name.toLowerCase().includes(query));
  return partial.length === 1 ? partial[0] : null;
}

export function resolveSessionTarget(
  snapshots: SessionLiveSnapshot[],
  currentWorkspaceId: string | null,
  target: string,
): SessionLiveSnapshot | null {
  const trimmed = target.trim();
  if (/^\d+$/u.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (index >= 0) {
      if (currentWorkspaceId) {
        const workspaceSnapshots = snapshots.filter(
          (snapshot) => snapshot.workspaceId === currentWorkspaceId,
        );
        if (index < workspaceSnapshots.length) return workspaceSnapshots[index];
      }
      if (index < snapshots.length) return snapshots[index];
    }
  }
  const query = trimmed.toLowerCase();
  return (
    snapshots.find(
      (snapshot) => snapshot.session.title.toLowerCase() === query,
    ) ??
    snapshots.find((snapshot) =>
      snapshot.session.title.toLowerCase().includes(query),
    ) ??
    snapshots.find((snapshot) =>
      `${snapshot.workspaceName} ${snapshot.session.title}`
        .toLowerCase()
        .includes(query),
    ) ??
    null
  );
}

export function buildPeekMessage(state: AppState, snapshot: SessionLiveSnapshot): string {
  const lines = [
    `👀 会话详情：${statusBadge(snapshot.liveStatus)} ${snapshot.session.title}`,
    `• 项目：${snapshot.workspaceName}`,
    `• 状态：${statusLabel(snapshot.liveStatus)}`,
  ];
  if (snapshot.session.model) lines.push(`• 模型：${snapshot.session.model}`);
  if (snapshot.pendingApprovals.length > 0) {
    lines.push(`• 待审批：${truncateChars(snapshot.pendingApprovals[0], 140)}`);
  }
  const messages = state.db.listMessages(snapshot.session.id, null, 200);
  const lastUser = [...messages].reverse().find((message) => {
    if (message.role !== "user") return false;
    const content = message.content as Record<string, unknown> | null;
    return typeof content?.text === "string" && content.text.trim().length > 0;
  });
  const lastAssistant = [...messages].reverse().find((message) => {
    if (message.role !== "assistant") return false;
    if (message.msgType !== "agentMessage" && message.msgType !== "text") {
      return false;
    }
    const content = message.content as Record<string, unknown> | null;
    return typeof content?.text === "string" && content.text.trim().length > 0;
  });
  const userText =
    lastUser &&
    typeof (lastUser.content as Record<string, unknown>).text === "string"
      ? truncateChars(
          String((lastUser.content as Record<string, unknown>).text).trim(),
          140,
        )
      : null;
  const assistantText =
    lastAssistant &&
    typeof (lastAssistant.content as Record<string, unknown>).text === "string"
      ? truncateChars(
          String(
            (lastAssistant.content as Record<string, unknown>).text,
          ).trim(),
          400,
        )
      : null;
  if (userText) lines.push(`\n最近提问：${userText}`);
  if (assistantText) lines.push(`\n最近回复：\n${assistantText}`);
  else if (!userText) lines.push("\n暂无消息记录。");
  lines.push("\n提示：项目会话可查询进度；如需项目操作，请明确目标后派发任务。");
  return lines.join("\n");
}

export function resolvePeerWorkspace(
  state: AppState,
  channel: BotChannelRecord,
  binding: BotSessionBinding | null,
): import("../types").Workspace | null {
  if (binding && !binding.workspaceId) return null;
  if (binding?.workspaceId) {
    const workspace = state.db.getWorkspace(binding.workspaceId);
    if (workspace) return workspace;
  }
  if (channel.defaultWorkspaceId) {
    const workspace = state.db.getWorkspace(channel.defaultWorkspaceId);
    if (workspace) return workspace;
  }
  return state.db.listWorkspaces()[0] ?? null;
}

export interface ResolvedBotRoute {
  providerId: string;
  providerName: string;
  model: string | null;
  availableModels: ProviderModel[];
}

export async function resolveBotRoute(
  state: AppState,
  channel: BotChannelRecord,
  fetchRemoteCatalog: boolean,
): Promise<ResolvedBotRoute> {
  const botSettings = parseWechatSettings(channel);
  const appSettings = state.db.loadSettings();
  const providers = state.allProviders();
  const engine = appSettings.defaultEngine ?? "codex";
  const providerUsable = (provider: Provider) =>
    provider.enabled &&
    (engine === "orbit" ? Boolean(provider.baseUrl?.trim()) : provider.agentType === "codex");
  const preferredProviderId =
    (botSettings.providerId?.trim() || null) ??
    (() => {
      const id = appSettings.defaultProviderId?.trim();
      if (!id) return null;
      if (id === "default" || providers.some((provider) => provider.id === id && provider.enabled)) {
        return id;
      }
      return null;
    })() ??
    state.ccswitchRecords.find(
      (record) => record.isCurrent && record.provider.enabled,
    )?.provider.id ??
    providers.find(providerUsable)?.id ??
    "default";

  if (preferredProviderId === "default") {
    const envModels = loadDefaultEnvCodexModels();
    return {
      providerId: "default",
      providerName: "默认环境",
      model: envModels[0]?.id ?? appSettings.defaultModel,
      availableModels: envModels,
    };
  }

  const resolved = state.resolveProviderWithSecret(preferredProviderId);
  if (!resolved) {
    return {
      providerId: preferredProviderId,
      providerName: preferredProviderId,
      model: appSettings.defaultModel,
      availableModels: [],
    };
  }
  const { provider, apiKey } = resolved;
  const availableModels = [...provider.models];
  const defaultModel = provider.defaultModel?.trim();
  if (defaultModel && !availableModels.some((model) => model.id === defaultModel)) {
    availableModels.unshift({
      id: defaultModel,
      displayName: null,
      reasoningLevels: [],
      contextWindow: null,
      autoCompactTokenLimit: null,
    });
  }
  if (fetchRemoteCatalog || availableModels.length === 0) {
    const format = provider.apiFormat ?? "openai-responses";
    for (const remote of await fetchProviderModels(provider.baseUrl, apiKey, {
      apiFormat: format,
      authMode: provider.authMode ?? (format === "anthropic" ? "x-api-key" : "bearer"),
      headers: provider.headers,
      defaultModel: provider.defaultModel,
      models: provider.models,
    })) {
      if (!availableModels.some((model) => model.id === remote.id)) {
        availableModels.push(remote);
      }
    }
  }
  const chosenModel =
    (provider.defaultModel?.trim() || null) ??
    availableModels[0]?.id ??
    appSettings.defaultModel;
  return {
    providerId: provider.id,
    providerName: provider.name,
    model: chosenModel,
    availableModels,
  };
}

export function createBotSessionWithRoute(
  state: AppState,
  workspaceId: string,
  customTitle: string | null,
  route: ResolvedBotRoute,
): Session {
  const settings = state.db.loadSettings();
  const title = customTitle?.trim() || "微信会话";
  const providerId = route.providerId === "default" ? null : route.providerId;
  const session = state.db.createSession(
    workspaceId,
    title,
    "codex",
    providerId,
    route.model,
    settings.defaultReasoningEffort,
    settings.defaultEngine ?? "codex",
  );
  state.emit("session:created", session);
  return session;
}

export async function bindPeerToWorkspace(
  state: AppState,
  channel: BotChannelRecord,
  peerId: string,
  workspace: import("../types").Workspace,
  contextToken: string | null,
  forceNewSession: boolean,
  customTitle: string | null,
): Promise<Session> {
  const route = await resolveBotRoute(state, channel, false);
  let session: Session | null = null;
  if (!forceNewSession) {
    session =
      state.db
        .listSessions(workspace.id, false)
        .find(
          (item) => (item.providerId ?? "default") === route.providerId,
        ) ?? null;
  }
  if (!session) {
    session = createBotSessionWithRoute(
      state,
      workspace.id,
      customTitle,
      route,
    );
  }
  state.db.upsertBotBinding(
    channel.id,
    peerId,
    workspace.id,
    session.id,
    contextToken,
  );
  state.emit("bot:bindings_changed", {});
  return session;
}

export async function ensurePeerSessionBinding(
  state: AppState,
  channel: BotChannelRecord,
  peerId: string,
  contextToken: string | null,
): Promise<BotSessionBinding> {
  const existing = state.db.getBotBinding(channel.id, peerId);
  if (existing) {
    const session = state.db.getSession(existing.sessionId);
    if (session?.ownerKind === "bot" && !session.isArchived && state.db.peerCanAccessBotSession(channel.id, peerId, session.id)) return existing;
  }
  const route = await resolveBotRoute(state, channel, false);
  const settings = state.db.loadSettings();
  const session = state.db.ensurePeerBotSession(channel.id, peerId, route.providerId === "default" ? null : route.providerId, route.model, settings.defaultReasoningEffort, settings.defaultEngine ?? "codex");
  if (contextToken) state.db.updateBotBindingContext(channel.id, peerId, contextToken);
  state.emit("session:created", session);
  state.emit("bot:bindings_changed", {});
  const binding = state.db.getBotBinding(channel.id, peerId);
  if (!binding) throw new Error(`无法加载会话绑定: ${session.id}`);
  return binding;
}

export async function sendTextWithCtx(
  state: AppState,
  channelId: string,
  peerId: string,
  contextToken: string | null,
  sessionId: string | null,
  taskId: string | null,
  text: string,
): Promise<void> {
  const channel = state.db.getBotChannel(channelId);
  if (!channel) throw BotError.config(`未找到渠道 ${channelId}`);
  const token = resolveChannelToken(state, channel);
  if (!token) throw BotError.authExpired();
  const settings = parseWechatSettings(channel);
  const gateway = state.botGateway as BotGateway;
  try {
    await gateway.client.sendTextMessage(
      settings.baseUrl,
      token,
      peerId,
      contextToken,
      text,
    );
    state.db.recordBotMessageLog(
      channelId,
      null,
      "outbound",
      peerId,
      sessionId,
      taskId,
      text,
      "sent",
      null,
    );
    gateway.setRuntimeState(state, channelId, "connected", null, true);
  } catch (error) {
    const errString = redactSecrets(errorMessage(error));
    state.db.recordBotMessageLog(
      channelId,
      null,
      "outbound",
      peerId,
      sessionId,
      taskId,
      text,
      "failed",
      errString,
    );
    if (error instanceof BotError && error.code === "auth_expired") {
      gateway.setRuntimeState(state, channelId, "auth_expired", errString, false);
    }
    state.emit("bot:activity", { channelId, direction: "outbound" });
    throw error;
  }
  state.emit("bot:activity", { channelId, direction: "outbound" });
}

export async function sendTextToPeer(
  state: AppState,
  channelId: string,
  peerId: string,
  sessionId: string | null,
  taskId: string | null,
  text: string,
): Promise<void> {
  const contextToken =
    state.db.getBotBinding(channelId, peerId)?.contextToken ?? null;
  await sendTextWithCtx(
    state,
    channelId,
    peerId,
    contextToken,
    sessionId,
    taskId,
    text,
  );
}

export async function notifyOtherSessionEvent(
  state: AppState,
  sessionId: string,
  taskId: string | null,
  body: string,
): Promise<void> {
  const channels = state.db.listBotChannels();
  const session = state.db.getSession(sessionId);
  if (!session) return;
  const workspace = session.workspaceId ? state.db.getWorkspace(session.workspaceId) : null;
  const workspaceName = workspace?.name ?? "未知项目";
  const message = `项目「${workspaceName}」· 会话「${session.title}」\n${body}`;
  for (const channel of channels) {
    const settings = parseWechatSettings(channel);
    if (
      !channel.enabled ||
      !settings.notifyOtherSessions ||
      resolveChannelToken(state, channel) === null
    ) {
      continue;
    }
    const ownerPeer =
      channel.ownerPeerId?.trim() || channel.allowedPeers[0] || null;
    if (!ownerPeer) continue;
    await sendTextToPeer(state, channel.id, ownerPeer, sessionId, taskId, message).catch(
      () => {
        // Cross-session notifications are best effort.
      },
    );
  }
}

export async function dispatchPromptToSession(
  state: AppState,
  channelId: string,
  peerId: string,
  sessionId: string,
  prompt: string,
): Promise<string> {
  const channel = state.db.getBotChannel(channelId);
  if (!channel) throw new Error("Bot 渠道已不存在");
  const gateway = state.botGateway as BotGateway;
  if (state.activeTasksBySession.has(sessionId)) {
    const queue = gateway.queuedPrompts.get(sessionId) ?? [];
    queue.push({ channelId, peerId, prompt });
    gateway.queuedPrompts.set(sessionId, queue);
    return sessionId;
  }
  const settings = parseWechatSettings(channel);
  const route = await resolveBotRoute(state, channel, false);
  let session = state.db.getSession(sessionId);
  if (!session) throw new Error("会话已不存在");
  route.model = session.model ?? route.model;
  if (session.ownerKind === "bot" && !state.db.peerCanAccessBotSession(channelId, peerId, session.id)) throw new Error("无权访问该 Bot 会话");
  const workspace = session.workspaceId ? state.db.getWorkspace(session.workspaceId) : null;
  if (session.ownerKind === "project" && !workspace) throw new Error("项目已不存在");

  // A thread created by a different provider cannot be rebound cleanly; start
  // an independent bot session instead of routing stale history through it.
  const providerMismatch =
    (session.engine ?? "codex") === "codex" &&
    session.nativeSessionId !== null &&
    (session.providerId ?? "default") !== route.providerId;
  if (providerMismatch) {
    const mismatchSettings = state.db.loadSettings();
    const fresh = session.ownerKind === "bot"
      ? state.db.createPeerBotSession(channelId, peerId, "微信会话", route.providerId === "default" ? null : route.providerId, route.model, mismatchSettings.defaultReasoningEffort, mismatchSettings.defaultEngine ?? "codex")
      : createBotSessionWithRoute(state, workspace!.id, null, route);
    const contextToken =
      state.db.getBotBinding(channelId, peerId)?.contextToken ?? null;
    if (workspace) state.db.upsertBotBinding(
      channelId,
      peerId,
      workspace.id,
      fresh.id,
      contextToken,
    );
    state.emit("bot:bindings_changed", {});
    session = fresh;
  }
  const activeSessionId = session.id;

  if (settings.sendAck) {
    await sendTextToPeer(
      state,
      channelId,
      peerId,
      activeSessionId,
      null,
      `🤖 已收到，正在「${workspace?.name ?? "Bot 工作区"}」中处理（${route.providerName} · ${route.model ?? "默认模型"}）...`,
    ).catch(() => {
      // A failed acknowledgement must not prevent the turn from starting.
    });
  }

  const beforeStaticSlugs = new Set<string>(
    (await state.staticServer.listSites()).map((site: StaticSiteEntry) => site.slug),
  );
  if (!gateway.activeBotTasks.has(activeSessionId)) {
    gateway.activeBotTasks.set(activeSessionId, {
      channelId,
      peerId,
      taskId: "",
      workspaceId: workspace?.id ?? "",
      workspaceName: workspace?.name ?? "Bot 工作区",
      beforeStaticSlugs,
    });
  }

  try {
    const output = await sendTurn(
      state,
      {
        sessionId: activeSessionId,
        prompt,
        providerId: route.providerId,
        model: route.model,
        reasoningEffort: null,
        approvalPolicy: null,
        attachments: [],
      },
      true,
    );
    const active = gateway.activeBotTasks.get(activeSessionId);
    if (active && active.taskId.length === 0) active.taskId = output.taskId;
    return activeSessionId;
  } catch (error) {
    const message = errorMessage(error);
    if (message === "当前会话正在执行，请先等待或停止当前任务") {
      const queue = gateway.queuedPrompts.get(activeSessionId) ?? [];
      queue.push({ channelId, peerId, prompt });
      gateway.queuedPrompts.set(activeSessionId, queue);
      return activeSessionId;
    }
    gateway.activeBotTasks.delete(activeSessionId);
    await sendTextToPeer(
      state,
      channelId,
      peerId,
      activeSessionId,
      null,
      `❌ 启动任务失败：${redactSecrets(message)}`,
    ).catch(() => {
      // The failure is returned to the caller as well.
    });
    throw new Error(mapErr(message));
  }
}

export async function handleRemoteApproval(
  state: AppState,
  binding: BotSessionBinding | null,
  decision: ApprovalDecisionKind,
): Promise<string> {
  if (!binding) return "当前没有待审批请求。";
  const requests = state.pendingApprovalsBySession.get(binding.sessionId) ?? [];
  if (requests.length === 0) return "当前会话没有待审批请求。";
  if (requests.length > 1) return "当前会话有多个待审批请求，请在桌面端逐项选择处理。";
  const pending = requests[0];
  try {
    await respondApproval(
      state,
      pending.runtimeId,
      pending.approvalId,
      decision,
    );
    return decision === "accept"
      ? "✅ 已批准该操作，Agent 继续执行。"
      : decision === "accept_for_session"
        ? "✅ 已批准并在本会话持续允许，Agent 继续执行。"
        : "🛑 已拒绝该操作。";
  } catch (error) {
    return `❌ 提交审批结果失败：${mapErr(error)}`;
  }
}

export function isPeerAllowed(channel: BotChannelRecord, peerId: string): boolean {
  if (channel.allowedPeers.length > 0) {
    return channel.allowedPeers.some((peer) => peer === peerId);
  }
  const owner = channel.ownerPeerId?.trim();
  if (owner) return owner === peerId;
  return false;
}

export function queuedPrompt(sessionId: string, prompt: QueuedBotPrompt): void {
  void sessionId;
  void prompt;
}

export function newTaskId(): string {
  return uuid();
}

export function taskSessionTitle(workspace: { name: string }): string {
  return `${workspace.name} · 任务`;
}

export function relativeRootFor(workspaceRoot: string): string {
  return path.basename(workspaceRoot);
}

export function activeTaskFor(
  gateway: BotGateway,
  sessionId: string,
): ActiveBotTask | null {
  return gateway.activeBotTasks.get(sessionId) ?? null;
}

export async function gitChangesSummary(state: AppState, workspaceId: string): Promise<string> {
  const workspace = state.db.getWorkspace(workspaceId);
  if (!workspace) return "";
  try {
    const entries = await listGitStatus(workspace.rootPath);
    return entries.length > 0 ? `\n\n📁 当前工作区变更文件：${entries.length} 个` : "";
  } catch {
    return "";
  }
}

export function taskReplyOrFallback(
  state: AppState,
  sessionId: string,
  taskId: string,
): string {
  const messages = state.db.listMessages(sessionId, null, 400);
  return extractTaskReplyText(messages, taskId) ?? "✅ 任务已完成（无文本输出）。";
}
