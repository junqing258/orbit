/**
 * Transport-independent Orbit session tool state and business operations.
 * Shared by the built-in kernel (in-process) and the legacy Codex HTTP MCP adapter.
 */
import type {
  ApprovalDecisionKind,
  ProviderModel,
  Session,
  TaskStatus,
} from "../types";
import { type AppState } from "../state";
import {
  interruptTurn,
  respondApproval,
  sendTurn,
  type SendTurnNormalizedInput,
} from "../agent-service";
import { listGitStatus } from "../workspace/git";
import {
  listProjectDirectory,
  readProjectFile,
  searchProjectText,
} from "./project-files";
import { type BotGateway } from "./gateway";
import {
  buildPeekMessage,
  collectAllSessionSnapshots,
  mapErr,
  parseWechatSettings,
  resolveChannelToken,
} from "./runtime";
import {
  readOnlyTool,
  required,
  validateArguments,
  type ToolArguments,
} from "./tools-spec";
import type {
  BotTarget,
  QueuedToolMessage,
  ToolScope,
} from "./tool-types";

export type { BotTarget, QueuedToolMessage, ToolScope } from "./tool-types";

export class SessionToolService {
  readonly scopes = new Map<string, ToolScope>();
  readonly deletions = new Map<string, string>();
  readonly messages = new Map<string, QueuedToolMessage[]>();

  findScopeBySession(sessionId: string): ToolScope | null {
    for (const scope of this.scopes.values()) {
      if (scope.sessionId === sessionId) return scope;
    }
    return null;
  }

  /** Register or refresh the scope for one session, reusing the token when the role is unchanged. */
  configureScope(sessionId: string, scope: ToolScope): string {
    let token: string | null = null;
    for (const [key, existing] of this.scopes) {
      if (existing.sessionId !== sessionId) continue;
      if (
        existing.botCoordinator === scope.botCoordinator &&
        existing.taskSession === scope.taskSession &&
        existing.reportOnly === scope.reportOnly
      ) {
        token = key;
      } else {
        this.scopes.delete(key);
      }
    }
    const finalToken = token ?? crypto.randomUUID();
    this.scopes.set(finalToken, scope);
    return finalToken;
  }

  deletionPending(sessionId: string): boolean {
    return this.deletions.has(sessionId);
  }

  scheduleDeletion(sessionId: string, taskId: string): void {
    this.deletions.set(sessionId, taskId);
  }

  takeDeletion(sessionId: string, taskId: string, status: TaskStatus): boolean {
    if (status === "running") return false;
    if (this.deletions.get(sessionId) !== taskId) return false;
    this.deletions.delete(sessionId);
    return status === "completed";
  }

  queueMessage(sessionId: string, message: QueuedToolMessage): void {
    const queue = this.messages.get(sessionId) ?? [];
    queue.push(message);
    this.messages.set(sessionId, queue);
  }

  clearQueue(sessionId: string): void {
    this.messages.delete(sessionId);
  }

  clearScopesForSession(sessionId: string): void {
    for (const [token, scope] of this.scopes) {
      if (scope.sessionId === sessionId) this.scopes.delete(token);
    }
  }

  clearSessionState(sessionId: string): void {
    this.messages.delete(sessionId);
    this.deletions.delete(sessionId);
    this.clearScopesForSession(sessionId);
  }
}

export function serviceOf(state: AppState): SessionToolService {
  const gateway = state.botGateway as BotGateway;
  if (!gateway.toolService) {
    gateway.toolService = new SessionToolService();
  }
  return gateway.toolService;
}

export async function executeOrbitTool(
  state: AppState,
  scope: ToolScope,
  name: string,
  args: unknown,
): Promise<unknown> {
  return executeTool(state, scope, name, args);
}

function sessionsPayload(
  state: AppState,
  currentWorkspace: string | null,
  currentSession: string | null,
  filterWorkspace: string | null,
): unknown {
  const snapshots = collectAllSessionSnapshots(state);
  const sessions = snapshots
    .filter(
      (snapshot) =>
        filterWorkspace === null || snapshot.workspaceId === filterWorkspace,
    )
    .map((snapshot) => ({
      id: snapshot.session.id,
      title: snapshot.session.title,
      workspaceId: snapshot.workspaceId,
      workspace: snapshot.workspaceName,
      model: snapshot.session.model,
      status: snapshot.liveStatus,
      current: currentSession === snapshot.session.id,
    }));
  return {
    sessions,
    count: sessions.length,
    currentWorkspaceId: currentWorkspace,
    currentWorkspaceCount: snapshots.filter(
      (snapshot) => snapshot.workspaceId === currentWorkspace,
    ).length,
    scope: "unarchived",
  };
}

function applySessionChange(
  state: AppState,
  session: Session,
  name: string,
  args: ToolArguments,
): unknown {
  if (name === "orbit_delete_session") {
    state.db.deleteSession(session.id);
    return { deleted: session.id, title: session.title };
  }
  if (name === "orbit_rename_session") {
    const title = required(args.title, "title");
    state.db.renameSession(session.id, title);
    return { renamed: session.id, title: title.trim() };
  }
  if (name === "orbit_set_model") {
    const raw = required(args.model, "model").trim();
    const model = ["auto", "default", "默认"].includes(raw.toLowerCase())
      ? null
      : raw;
    state.db.setSessionModel(session.id, model);
    return { sessionId: session.id, model, effective: "next_turn" };
  }
  throw new Error("未知的会话修改操作");
}

function createTaskSession(
  state: AppState,
  parentId: string,
  workspaceId: string,
  title: string,
  providerId: string,
  model: string | null,
  engine?: import("../types").EngineKind,
): Session {
  const session = state.db.createSession(
    workspaceId,
    title,
    "codex",
    providerId,
    model,
    null,
    engine ?? state.db.getSession(parentId)?.engine ?? state.db.loadSettings().defaultEngine ?? "codex",
  );
  try {
    state.db.markBotTaskSession(session.id, parentId);
  } catch (error) {
    state.db.deleteSession(session.id);
    throw error;
  }
  return session;
}

function selectSession(state: AppState, scope: ToolScope, session: Session): void {
  if (scope.bot) {
    if (session.ownerKind === "bot") {
      state.db.selectPeerBotSession(scope.bot.channelId, scope.bot.peerId, session.id);
      state.emit("bot:bindings_changed", {});
      return;
    }
    if (!session.workspaceId) throw new Error("会话缺少项目归属");
    const contextToken =
      state.db.getBotBinding(scope.bot.channelId, scope.bot.peerId)
        ?.contextToken ?? null;
    state.db.upsertBotBinding(
      scope.bot.channelId,
      scope.bot.peerId,
      session.workspaceId,
      session.id,
      contextToken,
    );
    state.emit("bot:bindings_changed", {});
  } else {
    state.emit("session:selected", session);
  }
}

function targetSessionFor(
  state: AppState,
  args: ToolArguments,
  origin: Session,
): Session {
  const id = args.sessionId ?? origin.id;
  const session = state.db.getSession(id);
  if (!session || session.isArchived) {
    throw new Error("未找到会话，请使用列表中的稳定 ID");
  }
  return session;
}

export async function executeTool(
  state: AppState,
  scope: ToolScope,
  name: string,
  argsValue: unknown,
): Promise<unknown> {
  const args = validateArguments(name, argsValue);
  if (scope.reportOnly && !readOnlyTool(name)) {
    throw new Error("任务结果汇总仅允许查询，不能重新派发或修改会话");
  }
  const origin = state.db.getSession(scope.sessionId);
  if (!origin) throw new Error("来源会话已不存在");

  if (name === "orbit_list_workspaces") {
    return state.db.listWorkspaces();
  }
  if (name.startsWith("orbit_project_")) {
    if (!scope.botCoordinator) throw new Error("仅 Bot 主会话可访问项目查询工具");
    const workspaceId = required(args.workspaceId, "workspaceId");
    const workspace = state.db.getWorkspace(workspaceId);
    if (!workspace) throw new Error("未找到项目");
    try {
      const relative = args.path ?? ".";
      const result = name === "orbit_project_git_status" ? await listGitStatus(workspace.rootPath)
        : name === "orbit_project_list_directory" ? await listProjectDirectory(workspace.rootPath, relative, args.offset)
          : name === "orbit_project_search" ? await searchProjectText(workspace.rootPath, required(args.query, "query"), args.offset)
          : await readProjectFile(workspace.rootPath, relative, args.offset);
      console.info(`bot project query tool=${name} workspace=${workspaceId} path=${JSON.stringify(relative)} status=ok`);
      return { workspaceId, workspace: workspace.name, path: relative, result };
    } catch (error) {
      console.info(`bot project query tool=${name} workspace=${workspaceId} path=${JSON.stringify(args.path ?? ".")} status=error`);
      throw error;
    }
  }
  if (name === "orbit_list_sessions") {
    return sessionsPayload(
      state,
      origin.workspaceId,
      origin.id,
      args.workspaceId ?? null,
    );
  }
  if (name === "orbit_list_models") {
    const engine = origin.engine ?? "codex";
    const provider = state.resolveRuntimeProvider(scope.providerId, engine);
    const models: ProviderModel[] =
      scope.providerId === "default"
        ? engine === "codex"
          ? (await import("../providers/ccswitch")).loadDefaultEnvCodexModels()
          : []
        : provider.models;
    return {
      provider: scope.providerId,
      configuredModel: origin.model,
      currentTurnModel: scope.model,
      models,
    };
  }
  if (name === "orbit_delegate_task") {
    if (
      !scope.botCoordinator ||
      scope.taskSession ||
      state.db.isBotTaskSession(origin.id)
    ) {
      throw new Error("仅 Bot 主会话可派发任务，任务会话应直接执行");
    }
    const workspaceId = required(args.workspaceId, "workspaceId");
    if (!state.db.getWorkspace(workspaceId)) throw new Error("未找到项目");
    const session = createTaskSession(
      state,
      origin.id,
      workspaceId,
      required(args.title, "title"),
      scope.providerId,
      scope.model,
      origin.engine,
    );
    state.emit("session:created", session);
    const prompt = `这是主会话派发的任务，请在本会话直接完成，不要再次派发。\n来源主会话 ID：${origin.id}\n项目 ID：${workspaceId}\n\n${required(args.prompt, "prompt")}`;
    const input: SendTurnNormalizedInput = {
      sessionId: session.id,
      prompt,
      providerId: scope.providerId,
      model: scope.model,
      reasoningEffort: origin.reasoningEffort,
      approvalPolicy: null,
      attachments: scope.attachments,
    };
    try {
      const dispatch = await sendOrQueue(state, {
        source: scope,
        input,
      });
      return {
        session,
        dispatch,
        mainSessionId: origin.id,
        selectionChanged: false,
      };
    } catch (error) {
      throw new Error(
        `已创建任务会话「${session.title}」（${session.id}），但启动失败：${mapErr(error)}。可修复后向该会话重试，无需重复新建。`,
      );
    }
  }
  if (name === "orbit_create_session") {
    if (origin.ownerKind === "bot") throw new Error("请通过任务派发创建项目任务会话");
    const workspaceId = args.workspaceId ?? origin.workspaceId;
    if (!workspaceId) throw new Error("请明确指定目标项目 ID");
    if (!state.db.getWorkspace(workspaceId)) throw new Error("未找到项目");
    const session = state.db.createSession(
      workspaceId,
      args.title ?? "新会话",
      "codex",
      scope.providerId,
      scope.model,
      null,
      origin.engine ?? state.db.loadSettings().defaultEngine ?? "codex",
    );
    state.emit("session:created", session);
    selectSession(state, scope, session);
    return { selected: session };
  }

  const session = targetSessionFor(state, args, origin);
  if (origin.ownerKind === "bot" && session.id !== origin.id) {
    if (session.ownerKind === "bot" && scope.bot && !state.db.peerCanAccessBotSession(scope.bot.channelId, scope.bot.peerId, session.id)) {
      throw new Error("无权访问该 Bot 会话");
    }
    if (session.ownerKind === "project" && !readOnlyTool(name)) {
      const taskFollowUp =
        ["orbit_send_message", "orbit_approve", "orbit_deny"].includes(name) &&
        state.db.botTaskParent(session.id) === origin.id;
      if (!taskFollowUp) throw new Error("项目会话操作须通过项目任务流程处理");
    }
  }
  switch (name) {
    case "orbit_get_session": {
      if (session.ownerKind === "bot") {
        return { session, messages: state.db.listMessages(session.id, null, 20) };
      }
      const snapshot = collectAllSessionSnapshots(state).find(
        (item) => item.session.id === session.id,
      );
      if (!snapshot) throw new Error("会话已不存在");
      return {
        session,
        details: buildPeekMessage(state, snapshot),
      };
    }
    case "orbit_select_session":
      selectSession(state, scope, session);
      return { selected: session };
    case "orbit_delete_session":
      if (session.id === origin.id) {
        const active = state.activeTasksBySession.get(origin.id);
        if (!active) throw new Error("当前任务已结束，请重试删除");
        const service = serviceOf(state);
        service.scheduleDeletion(origin.id, active.taskId);
        return {
          scheduled: true,
          sessionId: origin.id,
          deleteAfter: "current_turn_completed",
        };
      }
      if (
        state.activeTasksBySession.has(session.id) ||
        (state.pendingApprovalsBySession.get(session.id)?.length ?? 0) > 0
      ) {
        throw new Error("请先停止目标会话，等待结束后再删除");
      }
      applySessionChange(state, session, name, args);
      await clearDeletedSession(state, session);
      return { deleted: session.id, title: session.title };
    case "orbit_send_message": {
      const input: SendTurnNormalizedInput = {
        sessionId: session.id,
        prompt: required(args.prompt, "prompt"),
        providerId:
          session.id === origin.id
            ? scope.providerId
            : (session.providerId ?? "default"),
        model: session.model,
        reasoningEffort: session.reasoningEffort,
        approvalPolicy: null,
        attachments: scope.attachments,
      };
      return sendOrQueue(state, { source: scope, input });
    }
    case "orbit_stop_session": {
      const gateway = state.botGateway as BotGateway;
      gateway.queuedPrompts.delete(session.id);
      serviceOf(state).clearQueue(session.id);
      return interruptTurn(state, session.id);
    }
    case "orbit_approve":
    case "orbit_deny": {
      if (!scope.botCoordinator || scope.taskSession) {
        throw new Error("仅可信协调者会话可处理其他会话的审批请求");
      }
      if (session.id === origin.id) {
        throw new Error("模型不能批准当前会话自己的审批请求");
      }
      const authorizedTask = state.db.botTaskParent(session.id) === origin.id;
      const authorizedPeerSession =
        session.ownerKind === "bot" &&
        state.db
          .listBotBindingsForSession(origin.id)
          .some((binding) =>
            state.db.peerCanAccessBotSession(
              binding.channelId,
              binding.peerId,
              session.id,
            ),
          );
      if (!authorizedTask && !authorizedPeerSession) {
        throw new Error("该会话不在当前协调者的授权范围内");
      }
      const requests = state.pendingApprovalsBySession.get(session.id) ?? [];
      if (requests.length === 0) throw new Error("该会话没有待审批请求");
      if (requests.length > 1) throw new Error("该会话有多个待审批请求，请在桌面端逐项选择处理");
      const request = requests[0];
      const decision: ApprovalDecisionKind =
        name === "orbit_approve" ? "accept" : "decline";
      await respondApproval(
        state,
        request.runtimeId,
        request.approvalId,
        decision,
      );
      return { sessionId: session.id, decision };
    }
    case "orbit_rename_session":
    case "orbit_set_model": {
      const result = applySessionChange(state, session, name, args);
      state.emit("session:changed", { workspaceId: session.workspaceId });
      return result;
    }
    default:
      throw new Error("未知的 Orbit 工具");
  }
}


export async function sendOrQueue(
  state: AppState,
  message: QueuedToolMessage,
): Promise<unknown> {
  const gateway = state.botGateway as BotGateway;
  const id = message.input.sessionId;
  const service = serviceOf(state);
  if (state.activeTasksBySession.has(id)) {
    service.queueMessage(id, message);
    return { sessionId: id, queued: true };
  }
  if (message.source.bot) {
    const session = state.db.getSession(id);
    if (!session) throw new Error("目标会话不存在");
    const workspace = session.workspaceId ? state.db.getWorkspace(session.workspaceId) : null;
    if (!workspace && session.ownerKind !== "bot") throw new Error("项目不存在");
    if (!gateway.activeBotTasks.has(id)) {
      gateway.activeBotTasks.set(id, {
        channelId: message.source.bot.channelId,
        peerId: message.source.bot.peerId,
        taskId: "",
        workspaceId: workspace?.id ?? "",
        workspaceName: workspace?.name ?? "Bot 工作区",
        beforeStaticSlugs: new Set(),
      });
    }
  }
  try {
    const result = await sendTurn(state, message.input, message.source.bot !== null);
    if (!message.source.bot) {
      state.emit("agent:item_upsert", result.userMessage);
    }
    const active = gateway.activeBotTasks.get(id);
    if (active && active.taskId.length === 0) active.taskId = result.taskId;
    const session = state.db.getSession(id);
    if (session) {
      state.emit("session:changed", { workspaceId: session.workspaceId });
    }
    return { sessionId: id, taskId: result.taskId, sent: true };
  } catch (error) {
    if (state.activeTasksBySession.has(id)) {
      service.queueMessage(id, message);
      return { sessionId: id, queued: true };
    }
    gateway.activeBotTasks.delete(id);
    throw error;
  }
}

export async function submitTaskReport(
  state: AppState,
  input: SendTurnNormalizedInput,
): Promise<unknown> {
  const parent = state.db.getSession(input.sessionId);
  if (!parent) throw new Error("主会话已删除");
  const service = serviceOf(state);
  let bot: BotTarget | null = null;
  const cachedScope = service.findScopeBySession(parent.id);
  if (cachedScope?.bot) {
    bot = cachedScope.bot;
  } else {
    const binding = state.db
      .listBotBindingsForSession(parent.id)
      .find((item) => {
        const channel = state.db.getBotChannel(item.channelId);
        return (
          channel !== null &&
          channel.enabled &&
          parseWechatSettings(channel).syncDesktopTurns &&
          resolveChannelToken(state, channel) !== null
        );
      });
    if (binding) {
      bot = { channelId: binding.channelId, peerId: binding.peerId };
    } else if (parent.ownerKind === "project") {
      const legacy = state.db.legacyBotRoute(parent.id, input.taskReportId ?? null);
      const channel = legacy ? state.db.getBotChannel(legacy.channelId) : null;
      if (legacy && channel?.enabled && resolveChannelToken(state, channel)) bot = legacy;
    }
  }
  const source: ToolScope = {
    sessionId: parent.id,
    providerId: input.providerId ?? "default",
    model: input.model ?? null,
    bot,
    botCoordinator: true,
    taskSession: false,
    reportOnly: true,
    attachments: [],
  };
  return sendOrQueue(state, { source, input });
}

export async function drainMessages(
  state: AppState,
  sessionId: string,
  status: TaskStatus,
): Promise<void> {
  const gateway = state.botGateway as BotGateway;
  const service = serviceOf(state);
  if (status !== "completed") {
    const remaining = (service.messages.get(sessionId) ?? []).filter(
      (message) => message.input.taskReportId != null,
    );
    if (remaining.length === 0) service.messages.delete(sessionId);
    else service.messages.set(sessionId, remaining);
  }
  if (
    state.activeTasksBySession.has(sessionId) ||
    (gateway.queuedPrompts.get(sessionId)?.length ?? 0) > 0
  ) {
    return;
  }
  const next = (service.messages.get(sessionId) ?? []).shift() ?? null;
  if (!next) return;
  void (async () => {
    try {
      await sendOrQueue(state, next);
    } catch (error) {
      const reportId = next.input.taskReportId ?? null;
      if (reportId) {
        (await import("./reports")).retryLater(state, reportId);
      }
      const origin = next.source.sessionId;
      const saved = state.db.appendMessage(
        origin,
        null,
        null,
        "assistant",
        "text",
        { text: `排队消息启动失败：${mapErr(error)}` },
      );
      state.emit("agent:item_upsert", saved);
    }
  })();
}

export async function clearDeletedSession(
  state: AppState,
  session: Session,
): Promise<void> {
  const gateway = state.botGateway as BotGateway;
  gateway.queuedPrompts.delete(session.id);
  serviceOf(state).clearSessionState(session.id);
  state.sessionRuntimeMap.delete(session.id);
  for (const [nativeId, orbitId] of state.nativeToOrbitSession) {
    if (orbitId === session.id) state.nativeToOrbitSession.delete(nativeId);
  }
  state.emit("session:changed", {
    workspaceId: session.workspaceId,
    deletedSessionId: session.id,
  });
  state.emit("bot:bindings_changed", {});
  await (await import("../kernel/session-cleanup")).cleanupDeletedSession(state, session.id);
  state.db.deleteSessionOperation(`delete:${session.id}`);
}

export async function finishDeletion(
  state: AppState,
  sessionId: string,
  taskId: string,
  status: TaskStatus,
): Promise<void> {
  const gateway = state.botGateway as BotGateway;
  const service = serviceOf(state);
  if (!service.deletions.has(sessionId)) return;
  const release = await gateway.sendLock(sessionId);
  try {
    if (!service.takeDeletion(sessionId, taskId, status)) return;
    const session = state.db.getSession(sessionId);
    if (!session) return;
    const active = gateway.activeBotTasks.get(sessionId) ?? null;
    const contextToken = active
      ? state.db.getBotBinding(active.channelId, active.peerId)?.contextToken ?? null
      : null;
    try {
      state.db.deleteSession(sessionId);
    } catch (error) {
      console.warn(`deferred session deletion failed: ${String(error)}`);
      return;
    }
    gateway.activeBotTasks.delete(sessionId);
    await clearDeletedSession(state, session);
    await (await import("../kernel/session-cleanup")).cleanupDeletedSession(state, sessionId);
    if (active) {
      void (await import("./runtime")).sendTextWithCtx(
        state,
        active.channelId,
        active.peerId,
        contextToken,
        null,
        null,
        `✅ 已删除会话：${session.title}`,
      ).catch(() => {
        // Network delivery is best effort.
      });
    }
  } finally {
    release();
  }
}

export function takeDeletion(
  deletions: Map<string, string>,
  sessionId: string,
  taskId: string,
  status: TaskStatus,
): boolean {
  if (status === "running") return false;
  if (deletions.get(sessionId) !== taskId) return false;
  deletions.delete(sessionId);
  return status === "completed";
}

export const toolServerInternals = {
  sessionsPayload,
  applySessionChange,
  createTaskSession,
  takeDeletion,
};
