import Fastify, {
  type FastifyInstance,
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { AddressInfo } from "node:net";
import { listGitStatus } from "../workspace/git";
import { listProjectDirectory, readProjectFile, searchProjectText } from "./project-files";

import type {
  ApprovalDecisionKind,
  BotChannelRecord,
  BotSessionBinding,
  MessageItem,
  ProviderModel,
  SendTurnInput,
  Session,
  TaskStatus,
  TurnAttachment,
} from "../types";
import { type AppState } from "../state";
import {
  interruptTurn,
  respondApproval,
  sendTurn,
  type SendTurnNormalizedInput,
} from "../agent-service";
import { isPlainObject } from "../util";
import type { BotGateway } from "./gateway";
import {
  buildPeekMessage,
  collectAllSessionSnapshots,
  mapErr,
  parseWechatSettings,
  resolveChannelToken,
} from "./runtime";
import {
  mcpTools,
  readOnlyTool,
  required,
  toolSpecs,
  validateArguments,
  type ToolArguments,
} from "./tools-spec";

export interface BotTarget {
  channelId: string;
  peerId: string;
}

export interface ToolScope {
  sessionId: string;
  providerId: string;
  model: string | null;
  bot: BotTarget | null;
  botCoordinator: boolean;
  taskSession: boolean;
  reportOnly: boolean;
  attachments: TurnAttachment[];
}

export interface QueuedToolMessage {
  source: ToolScope;
  input: SendTurnNormalizedInput;
}

type ToolExecutor = (
  scope: ToolScope,
  name: string,
  args: unknown,
) => Promise<unknown>;

const MAX_BODY_BYTES = 1024 * 1024;

export class SessionToolServer {
  readonly address: string;
  readonly deletions = new Map<string, string>();
  readonly messages = new Map<string, QueuedToolMessage[]>();
  private readonly server: FastifyInstance;
  private closed = false;

  constructor(
    server: FastifyInstance,
    address: string,
    readonly scopes: Map<string, ToolScope> = new Map(),
  ) {
    this.server = server;
    this.address = address;
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    void this.server.close();
  }

  async deletionPending(sessionId: string): Promise<boolean> {
    return this.deletions.has(sessionId);
  }
}

export interface StartTransportResult {
  server: SessionToolServer;
}

export async function startTransport(
  scopes: Map<string, ToolScope>,
  execute: ToolExecutor,
): Promise<SessionToolServer> {
  const server = Fastify({ bodyLimit: MAX_BODY_BYTES, forceCloseConnections: true });
  server.removeAllContentTypeParsers();
  server.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => {
    done(null, body);
  });
  server.addHook("onRequest", async (request, reply) => {
    if (request.headers.origin) return reply.code(403).send();
    if (request.method !== "POST") return reply.code(405).send();
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (!pathname.startsWith("/mcp/") || !scopes.has(pathname.slice(5))) {
      return reply.code(404).send();
    }
  });
  server.setErrorHandler<FastifyError>((error, _request, reply) => {
    reply.code(error.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? 413 : 500).send();
  });
  server.post("/mcp/*", (request, reply) => handleHttp(scopes, execute, request, reply));
  await server.listen({ port: 0, host: "127.0.0.1" });
  const bound = server.server.address() as AddressInfo;
  return new SessionToolServer(server, `http://127.0.0.1:${bound.port}/mcp`, scopes);
}

async function handleHttp(
  scopes: Map<string, ToolScope>,
  execute: ToolExecutor,
  request: FastifyRequest,
  response: FastifyReply,
): Promise<void> {
  const pathname = new URL(request.url, "http://localhost").pathname;
  const scope = scopes.get(pathname.slice("/mcp/".length));
  if (!scope) {
    response.code(404).send();
    return;
  }
  const body = typeof request.body === "string" ? request.body : "";
  let message: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body);
    if (!isPlainObject(parsed)) throw new Error("not an object");
    message = parsed;
  } catch {
    response.code(400).send();
    return;
  }
  if (message.id === undefined) {
    response.code(202).send();
    return;
  }
  const id = message.id;
  const method = typeof message.method === "string" ? message.method : "";
  let result: unknown;
  let error: unknown = null;
  if (method === "initialize") {
    const params = isPlainObject(message.params) ? message.params : {};
    result = {
      protocolVersion:
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "orbit_sessions", version: "0.0.1" },
    };
  } else if (method === "ping") {
    result = {};
  } else if (method === "tools/list") {
    result = { tools: mcpTools(scope) };
  } else if (method === "tools/call") {
    const params = isPlainObject(message.params) ? message.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args = params.arguments ?? {};
    try {
      validateArguments(name, args);
      const value = await execute(scope, name, args);
      result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: false };
    } catch (toolError) {
      result = {
        content: [{ type: "text", text: mapErr(toolError) }],
        isError: true,
      };
    }
  } else {
    error = { code: -32601, message: "Method not found" };
  }
  response.code(200).type("application/json").send(
    JSON.stringify(
      error
        ? { jsonrpc: "2.0", id, error }
        : { jsonrpc: "2.0", id, result },
    ),
  );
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
): Session {
  const session = state.db.createSession(
    workspaceId,
    title,
    "codex",
    providerId,
    model,
    null,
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
    const provider = state.resolveRuntimeProvider(scope.providerId);
    const models: ProviderModel[] =
      scope.providerId === "default"
        ? (await import("../providers/ccswitch")).loadDefaultEnvCodexModels()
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
      const taskFollowUp = name === "orbit_send_message" && state.db.botTaskParent(session.id) === origin.id;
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
        const server = (state.botGateway as BotGateway).toolServer;
        if (!server) throw new Error("工具服务已停止");
        server.deletions.set(origin.id, active.taskId);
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
      gateway.toolServer?.messages.delete(session.id);
      return interruptTurn(state, session.id);
    }
    case "orbit_approve":
    case "orbit_deny": {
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
  const server = gateway.toolServer;
  if (state.activeTasksBySession.has(id)) {
    if (!server) throw new Error("工具服务已停止");
    const queue = server.messages.get(id) ?? [];
    queue.push(message);
    server.messages.set(id, queue);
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
      if (!server) throw new Error("工具服务已停止");
      const queue = server.messages.get(id) ?? [];
      queue.push(message);
      server.messages.set(id, queue);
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
  const gateway = state.botGateway as BotGateway;
  let bot: BotTarget | null = null;
  const cachedScope = gateway.toolServer
    ? [...gateway.toolServer.scopes.values()].find(
        (scope) => scope.sessionId === parent.id,
      )
    : null;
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
  const server = gateway.toolServer;
  if (!server) return;
  if (status !== "completed") {
    const remaining = (server.messages.get(sessionId) ?? []).filter(
      (message: QueuedToolMessage) => message.input.taskReportId != null,
    );
    if (remaining.length === 0) server.messages.delete(sessionId);
    else server.messages.set(sessionId, remaining);
  }
  if (
    state.activeTasksBySession.has(sessionId) ||
    (gateway.queuedPrompts.get(sessionId)?.length ?? 0) > 0
  ) {
    return;
  }
  const next = (server.messages.get(sessionId) ?? []).shift() ?? null;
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
  if (gateway.toolServer) {
    gateway.toolServer.messages.delete(session.id);
    for (const [token, scope] of gateway.toolServer.scopes) {
      if (scope.sessionId === session.id) gateway.toolServer.scopes.delete(token);
    }
  }
  state.sessionRuntimeMap.delete(session.id);
  for (const [nativeId, orbitId] of state.nativeToOrbitSession) {
    if (orbitId === session.id) state.nativeToOrbitSession.delete(nativeId);
  }
  state.emit("session:changed", {
    workspaceId: session.workspaceId,
    deletedSessionId: session.id,
  });
  state.emit("bot:bindings_changed", {});
}

export async function finishDeletion(
  state: AppState,
  sessionId: string,
  taskId: string,
  status: TaskStatus,
): Promise<void> {
  const gateway = state.botGateway as BotGateway;
  const server = gateway.toolServer;
  if (!server) return;
  const deletionTask = server.deletions.get(sessionId);
  if (deletionTask === undefined || deletionTask !== taskId || status === "running") {
    return;
  }
  const release = await gateway.sendLock(sessionId);
  try {
    if (!takeDeletion(server.deletions, sessionId, taskId, status)) return;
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

export function createToolServerExecutor(state: AppState): ToolExecutor {
  return (scope, name, args) => executeTool(state, scope, name, argsValue(args));
}

function argsValue(args: unknown): unknown {
  return args;
}

export const toolServerInternals = {
  toolSpecs,
  sessionsPayload,
  applySessionChange,
  createTaskSession,
  takeDeletion,
};

export type { BotChannelRecord, BotSessionBinding, MessageItem, SendTurnInput };
