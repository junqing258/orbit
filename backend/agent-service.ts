import fs from "node:fs";
import type {
  ApprovalDecisionKind,
  EngineKind,
  MessageItem,
  RuntimeInfo,
  RuntimeSpawnSpec,
  SendTurnInput,
  SendTurnOutput,
  Session,
  TurnAttachment,
} from "./types";
import { detectCodexBinary } from "./codex/detect";
import { isMissingThreadError } from "./codex/errors";
import { isMissingSessionError } from "./kernel/errors";
import { configureSessionTools, sessionToolInstructions } from "./bot/coop";
import { serviceOf } from "./bot/session-tool-service";
import { type AppState } from "./state";
import { errorMessage, now, uuid } from "./util";

export interface SendTurnNormalizedInput extends SendTurnInput {
  /** Missing field: inherit session preferences. Explicit null: CLI default. */
  providerId?: string | null;
  attachments: TurnAttachment[];
  taskReportId?: string | null;
}

export interface InterruptTurnOutput {
  outcome: "requested" | "already_stopped";
  taskId: string | null;
}

export interface SendTurnOptions {
  taskReportId?: string | null;
}

function sessionEngine(session: Session): EngineKind {
  return session.engine ?? "codex";
}

function spawnSpecFor(
  engine: EngineKind,
  options: {
    runtimeId: string;
    providerId: string;
    provider: ReturnType<AppState["resolveRuntimeProvider"]>;
    executablePath: string;
    envOverrides: Record<string, string>;
  },
): RuntimeSpawnSpec {
  const spec: RuntimeSpawnSpec = {
    runtimeId: options.runtimeId,
    agentType: "codex",
    providerId: options.providerId,
    configVersion: options.provider.configVersion,
    executablePath: options.executablePath,
    baseUrl: options.provider.baseUrl,
    apiKey: options.provider.apiKey,
    envOverrides: options.envOverrides,
    models: options.provider.models,
  };
  if (engine === "orbit") {
    spec.apiFormat = options.provider.apiFormat ?? "openai-responses";
    spec.authMode = options.provider.authMode;
    spec.headers = options.provider.headers;
    spec.requestExtra = options.provider.requestExtra;
    spec.defaultModel = options.provider.defaultModel;
  }
  return spec;
}

async function ensureRuntime(
  state: AppState,
  engine: EngineKind,
  options: {
    providerId: string;
    provider: ReturnType<AppState["resolveRuntimeProvider"]>;
    settings: ReturnType<AppState["db"]["loadSettings"]>;
    envOverrides: Record<string, string>;
  },
): Promise<{ runtimeId: string; kernel: ReturnType<AppState["resolveKernel"]> }> {
  const kernel = state.resolveKernel(engine);
  const poolKey = {
    agentType: "codex" as const,
    engine,
    providerId: options.providerId,
    configVersion: options.provider.configVersion,
  };
  const reusable = state.runtimePool.findReusable(poolKey);
  if (reusable) {
    return { runtimeId: reusable.id, kernel };
  }
  let executablePath = "";
  if (engine === "codex") {
    const binary = await detectCodexBinary(options.settings.codexPath);
    if (!binary.found || !binary.path) throw new Error(binary.message);
    executablePath = binary.path;
  }
  const runtimeId = `rt-${uuid()}`;
  const spec = spawnSpecFor(engine, {
    runtimeId,
    providerId: options.providerId,
    provider: options.provider,
    executablePath,
    envOverrides: options.envOverrides,
  });
  const handle = await kernel.start(spec);
  const timestamp = now();
  const info: RuntimeInfo = {
    id: handle.runtimeId,
    agentType: "codex",
    engine,
    providerId: options.providerId,
    configVersion: options.provider.configVersion,
    processId: handle.processId,
    status: "ready",
    activeTasks: 0,
    createdAt: timestamp,
    lastActiveAt: timestamp,
  };
  state.registerRuntime(info);
  return { runtimeId: handle.runtimeId, kernel };
}

/** Creates a native fork and atomically caches the selected turn history. */
export async function forkSession(
  state: AppState,
  sessionId: string,
  messageId: string,
): Promise<Session> {
  const source = state.db.getSession(sessionId);
  if (!source) throw new Error("未找到会话");
  if (
    source.status === "running" ||
    source.status === "waiting_approval" ||
    state.activeTasksBySession.has(sessionId)
  ) {
    throw new Error("请等待当前任务结束后再创建分支");
  }
  const engine = sessionEngine(source);
  const nativeId = source.nativeSessionId;
  if (!nativeId) {
    throw new Error(
      engine === "orbit" ? "此会话还没有可分支的上下文" : "此会话还没有 Codex 上下文",
    );
  }
  const forkPoint = state.db.messageForkPoint(sessionId, messageId);
  if (!source.workspaceId) throw new Error("Bot 会话暂不支持创建分支");
  const workspace = state.db.getWorkspace(source.workspaceId);
  if (!workspace) throw new Error("未找到项目");
  const settings = state.db.loadSettings();
  const providerId = source.providerId ?? "default";
  if (engine === "orbit" && providerId === "default") {
    throw new Error(
      "provider error: 独立内核需要已配置 API 的供应商，请选择供应商后再创建分支",
    );
  }
  const provider = state.resolveRuntimeProvider(providerId, engine);
  if (engine === "orbit" && !provider.baseUrl) {
    throw new Error(
      "provider error: 独立内核需要已配置 API 的供应商（Base URL 与凭据）",
    );
  }
  const staticContext = await state.staticServer.agentContext();
  const staticEnv = staticContext?.envOverrides ?? {};
  const { runtimeId, kernel } = await ensureRuntime(state, engine, {
    providerId,
    provider,
    settings,
    envOverrides: staticEnv,
  });
  const forkId = await kernel.forkAtTurn(
    runtimeId,
    nativeId,
    forkPoint.turnId,
    workspace.rootPath,
    source.model,
  );
  try {
    const fork = state.db.forkSessionHistory(source, forkId, forkPoint.endSeq, {
      sessionId: engine === "orbit" ? forkId : undefined,
      engine,
    });
    if (engine === "orbit") {
      state.db.completeSessionOperation(`fork:${forkId}`);
    }
    state.nativeToOrbitSession.set(forkId, fork.id);
    return fork;
  } catch (error) {
    if (engine === "orbit") {
      state.db.deleteSessionOperation(`fork:${forkId}`);
      try {
        fs.rmSync(
          state.orbitAdapter.sessionDir(forkId),
          { recursive: true, force: true },
        );
      } catch {
        // Best effort cleanup.
      }
    }
    throw error;
  }
}

/** Core turn orchestration shared by UI commands and the bot gateway. */
export async function sendTurn(
  state: AppState,
  input: SendTurnNormalizedInput,
  fromBot: boolean,
): Promise<SendTurnOutput> {
  const gateway = state.botGateway as import("./bot/gateway").BotGateway;
  const releaseSendLock = await gateway.sendLock(input.sessionId);
  try {
    if (await gateway.deletionPending(input.sessionId)) {
      throw new Error("当前会话已安排删除，请等待本轮结束");
    }
    if (state.activeTasksBySession.has(input.sessionId)) {
      throw new Error("当前会话正在执行，请先等待或停止当前任务");
    }
    const session = state.db.getSession(input.sessionId);
    if (!session) throw new Error(`未找到会话: ${input.sessionId}`);
    if (session.isArchived) throw new Error("请先恢复已归档的会话再发送消息");
    const engine = sessionEngine(session);
    const workspace = session.workspaceId ? state.db.getWorkspace(session.workspaceId) : null;
    if (session.ownerKind === "project" && !workspace) {
      throw new Error(`未找到项目工作空间: ${session.workspaceId}`);
    }
    const workspaceRoot = workspace?.rootPath ?? state.botWorkspacePath();
    if (session.ownerKind === "bot") fs.mkdirSync(workspaceRoot, { recursive: true });
    const settings = state.db.loadSettings();

    let executablePath = "";
    if (engine === "codex") {
      const binary = await detectCodexBinary(settings.codexPath);
      if (!binary.found || !binary.path) throw new Error(binary.message);
      executablePath = binary.path;
    }

    const chosenProviderId =
      input.providerId ?? session.providerId ?? state.effectiveDefaultProviderId() ?? "default";
    if (engine === "orbit" && chosenProviderId === "default") {
      throw new Error(
        "provider error: 独立内核需要选择已配置 API 的供应商（请在设置中选择供应商与模型）",
      );
    }
    const provider = state.resolveRuntimeProvider(chosenProviderId, engine);
    if (engine === "orbit" && !provider.baseUrl) {
      throw new Error(
        "provider error: 独立内核需要已配置 API 的供应商（Base URL 与凭据）",
      );
    }
    let providerOrigin: string | null = null;
    if (provider.baseUrl) {
      try {
        providerOrigin = new URL(provider.baseUrl).origin;
      } catch {
        providerOrigin = null;
      }
    }

    const staticContext = await state.staticServer.agentContext();
    const staticEnv = staticContext?.envOverrides ?? {};
    const taskSession = state.db.isBotTaskSession(session.id);
    const botCoordinator =
      session.ownerKind === "bot" || fromBot || state.db.listBotBindingsForSession(session.id).length > 0;
    const toolInstructions = sessionToolInstructions(
      session.id,
      workspace?.id ?? "Bot 工作区",
      botCoordinator,
      taskSession,
      Boolean(input.taskReportId),
    );
    const staticInstructions = staticContext
      ? `${staticContext.developerInstructions}\n\n${toolInstructions}`
      : toolInstructions;
    const writableRoots = staticContext ? [staticContext.rootDir] : [];

    const chosenModel =
      input.model ??
      session.model ??
      provider.defaultModel ??
      settings.defaultModel;
    const chosenEffort =
      input.reasoningEffort ??
      session.reasoningEffort ??
      settings.defaultReasoningEffort;
    const chosenApprovalPolicy =
      input.approvalPolicy ?? settings.approvalPolicy;

    const kernel = state.resolveKernel(engine);
    const poolKey = {
      agentType: "codex" as const,
      engine,
      providerId: chosenProviderId,
      configVersion: provider.configVersion,
    };
    let runtimeId: string;
    const reusable = state.runtimePool.findReusable(poolKey);
    if (reusable) {
      runtimeId = reusable.id;
    } else {
      const handle = await kernel.start(
        spawnSpecFor(engine, {
          runtimeId: `rt-${uuid()}`,
          providerId: chosenProviderId,
          provider,
          executablePath,
          envOverrides: staticEnv,
        }),
      );
      const timestamp = now();
      const info: RuntimeInfo = {
        id: handle.runtimeId,
        agentType: "codex",
        engine,
        providerId: chosenProviderId,
        configVersion: provider.configVersion,
        processId: handle.processId,
        status: "ready",
        activeTasks: 0,
        createdAt: timestamp,
        lastActiveAt: timestamp,
      };
      state.registerRuntime(info);
      runtimeId = handle.runtimeId;
    }

    console.info(
      `resolved turn route session=${session.id} engine=${engine} runtime=${runtimeId} provider=${chosenProviderId} ` +
        `config_version=${provider.configVersion} provider_origin=${providerOrigin ?? "codex-default"} ` +
        `model=${chosenModel ?? "codex-default"}`,
    );

    if (engine === "orbit") {
      let bot: { channelId: string; peerId: string } | null = null;
      if (fromBot) {
        const active = gateway.activeBotTasks.get(session.id);
        if (!active) throw new Error("未找到 Bot 消息来源");
        bot = { channelId: active.channelId, peerId: active.peerId };
      }
      const scope = {
        sessionId: session.id,
        providerId: chosenProviderId,
        model: chosenModel,
        bot,
        botCoordinator,
        taskSession,
        reportOnly: Boolean(input.taskReportId),
        attachments: input.attachments,
      };
      serviceOf(state).configureScope(session.id, scope);
      kernel.configureSessionTools(runtimeId, session.id, {
        scope,
        instructions: staticInstructions,
      });
    } else {
      const toolConfig = await configureSessionTools(
        state,
        session.id,
        fromBot,
        chosenProviderId,
        chosenModel,
        input.attachments,
        Boolean(input.taskReportId),
      );
      kernel.configureSessionTools(runtimeId, session.id, toolConfig);
      if (session.nativeSessionId) {
        kernel.configureSessionTools(runtimeId, session.nativeSessionId, toolConfig);
      }
    }

    const role: [boolean, boolean, boolean] = [
      botCoordinator,
      taskSession,
      Boolean(input.taskReportId),
    ];
    const roleChanged = gateway.instructionRoleChanged(session.id, role);
    const alreadyAttached =
      state.sessionRuntimeMap.get(session.id) === runtimeId && !roleChanged;

    let nativeSessionId: string;
    if (session.nativeSessionId) {
      if (alreadyAttached) {
        nativeSessionId = session.nativeSessionId;
      } else {
        try {
          const snapshot = await kernel.resumeSessionWithOptions(
            runtimeId,
            session.nativeSessionId,
            staticInstructions,
            writableRoots,
          );
          if (snapshot.nativeSessionId !== session.nativeSessionId) {
            state.db.updateSessionNativeId(session.id, snapshot.nativeSessionId);
          }
          nativeSessionId = snapshot.nativeSessionId;
        } catch (error) {
          if (engine === "orbit") {
            if (isMissingSessionError(error)) {
              throw new Error(
                "此独立内核会话的本地上下文缺失，无法继续；请新建会话或从旧会话显式迁移",
              );
            }
            throw error;
          }
          if (!isMissingThreadError(error)) throw error;
          console.warn(
            `resume_session failed for session ${session.id} (thread ${session.nativeSessionId}): ` +
              `${errorMessage(error)}; creating fresh Codex thread`,
          );
          const created = await kernel.createSession(runtimeId, {
            sessionId: session.id,
            cwd: workspaceRoot,
            model: chosenModel,
            approvalPolicy: chosenApprovalPolicy,
            sandboxMode: settings.sandboxMode,
            developerInstructions: staticInstructions,
            writableRoots,
          });
          state.db.updateSessionNativeId(session.id, created.nativeSessionId);
          nativeSessionId = created.nativeSessionId;
        }
      }
    } else {
      const created = await kernel.createSession(runtimeId, {
        sessionId: session.id,
        cwd: workspaceRoot,
        model: chosenModel,
        approvalPolicy: chosenApprovalPolicy,
        sandboxMode: settings.sandboxMode,
        developerInstructions: staticInstructions,
        writableRoots,
      });
      state.db.updateSessionNativeId(session.id, created.nativeSessionId);
      nativeSessionId = created.nativeSessionId;
    }

    state.nativeToOrbitSession.set(nativeSessionId, session.id);
    state.sessionRuntimeMap.set(session.id, runtimeId);
    await gateway.rememberInstructionRole(session.id, role);

    if (engine === "orbit" && (input.providerId !== undefined || input.model !== undefined || input.reasoningEffort !== undefined)) {
      state.db.updateSessionTurnSettings(session.id, {
        ...(input.providerId !== undefined
          ? { providerId: chosenProviderId === "default" ? null : chosenProviderId }
          : {}),
        ...(input.model !== undefined ? { model: chosenModel } : {}),
        ...(input.reasoningEffort !== undefined
          ? { reasoningEffort: chosenEffort }
          : {}),
      });
    }

    const taskId = uuid();
    state.db.insertTask({
      id: taskId,
      sessionId: session.id,
      nativeTurnId: null,
      runtimeId,
      providerId: chosenProviderId,
      configVersion: provider.configVersion,
      status: "running",
      errorMessage: null,
      startedAt: now(),
      completedAt: null,
    });

    const userContent: Record<string, unknown> =
      input.attachments.length === 0
        ? { text: input.prompt }
        : { text: input.prompt, attachments: input.attachments };
    if (input.taskReportId) {
      userContent.orbitTaskReportId = input.taskReportId;
      userContent.orbitDisplayText =
        "收到任务会话的执行结果，正在主会话汇总。";
    }
    const userMessage = state.db.appendMessage(
      session.id,
      taskId,
      null,
      "user",
      "text",
      userContent,
    );

    const promptSnapshot = input.prompt;
    if (fromBot) {
      state.emit("agent:item_upsert", userMessage);
      state.emit("task:status_changed", {
        sessionId: session.id,
        taskId,
        status: "running",
        errorMessage: null,
      });
    }
    state.orbitEvents.send({
      type: "user_turn_started",
      sessionId: session.id,
      taskId,
      prompt: promptSnapshot,
      fromBot,
      internalReport: Boolean(input.taskReportId),
    });

    const generatedTitle = state.db.generateSessionTitle(session.id);
    if (generatedTitle) {
      state.emit("session:title_updated", {
        sessionId: session.id,
        title: generatedTitle,
        updatedAt: now(),
      });
    }

    state.activeTasksBySession.set(session.id, {
      taskId,
      runtimeId,
      nativeTurnId: "",
      engine,
    });
    state.runtimePool.incrementActiveTasks(runtimeId);

    const sendRequest = (nativeId: string, prompt: string) =>
      kernel.sendTurn(runtimeId, {
        sessionId: session.id,
        nativeSessionId: nativeId,
        taskId,
        prompt,
        model: chosenModel,
        reasoningEffort: chosenEffort,
        approvalPolicy: chosenApprovalPolicy,
        sandboxMode: settings.sandboxMode,
        writableRoots,
        attachments: input.attachments,
      });

    let turn: { nativeTurnId: string };
    try {
      try {
        turn = await sendRequest(nativeSessionId, input.prompt);
      } catch (error) {
        if (engine !== "codex" || !isMissingThreadError(error)) throw error;
        console.warn(
          `send_turn failed with stale thread ${nativeSessionId} for session ${session.id}; ` +
            "recreating thread and retrying once",
        );
        const created = await kernel.createSession(runtimeId, {
          sessionId: session.id,
          cwd: workspaceRoot,
          model: chosenModel,
          approvalPolicy: chosenApprovalPolicy,
          sandboxMode: settings.sandboxMode,
          developerInstructions: staticInstructions,
          writableRoots,
        });
        nativeSessionId = created.nativeSessionId;
        state.db.updateSessionNativeId(session.id, nativeSessionId);
        state.nativeToOrbitSession.set(nativeSessionId, session.id);
        turn = await sendRequest(nativeSessionId, input.prompt);
      }
    } catch (error) {
      const message = errorMessage(error);
      state.runtimePool.decrementActiveTasks(runtimeId);
      state.activeTasksBySession.delete(session.id);
      try {
        state.db.updateTaskStatus(taskId, "failed", message);
        state.db.updateSessionStatus(session.id, "error");
      } catch {
        // Best effort during failure handling.
      }
      if (fromBot) {
        state.emit("task:status_changed", {
          sessionId: session.id,
          taskId,
          status: "failed",
          errorMessage: message,
        });
      }
      throw new Error(message);
    }

    state.db.updateTaskNativeTurnId(taskId, turn.nativeTurnId);
    // Fast turns can complete and be removed by the event bridge before the
    // turn/start response arrives; do not resurrect them as active tasks.
    const active = state.activeTasksBySession.get(session.id);
    if (active && active.taskId === taskId) {
      active.nativeTurnId = turn.nativeTurnId;
      state.db.updateSessionStatus(session.id, "running");
    }

    return {
      taskId,
      runtimeId,
      userMessage: userMessage as MessageItem,
    };
  } finally {
    releaseSendLock();
  }
}

export async function interruptTurn(
  state: AppState,
  sessionId: string,
): Promise<InterruptTurnOutput> {
  const active = state.activeTasksBySession.get(sessionId);
  if (!active) {
    state.db.recoverInactiveSessions(sessionId);
    return { outcome: "already_stopped", taskId: null };
  }
  const engine = active.engine ?? state.db.getSession(sessionId)?.engine ?? "codex";
  const kernel = state.resolveKernel(engine);
  const target = engine === "orbit" ? active.nativeTurnId || active.taskId : active.nativeTurnId;
  await kernel.interruptTurn(active.runtimeId, target);
  return { outcome: "requested", taskId: active.taskId };
}

export async function respondApproval(
  state: AppState,
  runtimeId: string,
  approvalId: string,
  decision: ApprovalDecisionKind,
): Promise<void> {
  const kernel = state.resolveKernel(state.runtimeEngineFor(runtimeId));
  const handled = await kernel.respondApproval(runtimeId, {
    approvalId,
    decision,
  });
  if (handled === false) return;

  let resolvedSessionId: string | null = null;
  for (const [sessionId, list] of state.pendingApprovalsBySession) {
    const before = list.length;
    const remaining = list.filter((request) => request.approvalId !== approvalId);
    if (remaining.length !== before) resolvedSessionId = sessionId;
    if (remaining.length === 0) state.pendingApprovalsBySession.delete(sessionId);
    else state.pendingApprovalsBySession.set(sessionId, remaining);
  }
  if (resolvedSessionId) {
    try {
      state.db.updateSessionStatus(resolvedSessionId, "running");
    } catch {
      // Session may be gone.
    }
    state.emit("agent:approval_resolved", {
      sessionId: resolvedSessionId,
      approvalId,
    });
    state.orbitEvents.send({
      type: "approval_resolved",
      sessionId: resolvedSessionId,
      approvalId,
    });
  } else {
    state.emit("agent:approval_resolved", { approvalId });
  }
}

export function listPendingApprovals(state: AppState): unknown[] {
  const requests = [...state.pendingApprovalsBySession.values()]
    .flat()
    .sort((a, b) =>
      a.sessionId === b.sessionId
        ? a.approvalId.localeCompare(b.approvalId)
        : a.sessionId.localeCompare(b.sessionId),
    );
  return requests;
}

export function newSessionModel(
  explicit: string | null,
  provider: { defaultModel: string | null; models: Array<{ id: string }> } | null,
  globalDefault: string | null,
): string | null {
  if (explicit) return explicit;
  if (provider) {
    const model = provider.defaultModel?.trim();
    if (model) return model;
    return provider.models[0]?.id ?? null;
  }
  return globalDefault;
}

export function isMissingThread(error: unknown): boolean {
  return isMissingThreadError(error);
}

export function runtimeInfoFor(
  state: AppState,
  runtimeId: string,
): RuntimeInfo | null {
  return state.runtimePool.list().find((runtime) => runtime.id === runtimeId) ?? null;
}
