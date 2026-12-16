import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { AppState } from "../state";
import type {
  ApprovalDecision,
  CreateSessionReq,
  NativeSessionInfo,
  NativeSessionSnapshot,
  ProviderModel,
  RequestRouteDiagnostic,
  RuntimeSpawnSpec,
  RuntimeStatus,
  SendTurnReq,
  TaskStatus,
  TurnStarted,
} from "../types";
import { errorMessage, redactSecrets, uuid } from "../util";
import { MissingSessionError } from "./errors";
import type { AgentEvent, AgentKernel, KernelStartHandle } from "./interface";
import { AgentLoop, type TurnResult } from "./loop";
import type { TurnRuntime } from "./adapter-types";
import { buildSystemPrompt, resolveEffectivePromptConfig } from "./context";
import { contextWindowFor } from "./pricing";
import { getProvider, isProviderFormat } from "./providers";
import { TranscriptStore, defaultMeta } from "./transcript";
import { traceDir } from "./trace";
import { ApprovalGate, type ApprovalPolicy, type SandboxMode } from "./tools/approval-gate";
import { kernelCapabilities } from "./tools/bash";
import { ToolRegistry } from "./tools/registry";
import { normalizeWebSearchSettings } from "./tools/web-search";
import type { KernelConfig, ProviderFormat, SessionConfigSnapshot, SessionMeta } from "./types";
import { sessionToolInstructions } from "../bot/tools-spec";
import type { ToolScope } from "../bot/session-tool-service";
import { sanitizeRequestExtra } from "./providers/request-extra";

interface SessionToolConfig {
  scope?: ToolScope;
  instructions?: string | null;
}

interface LogicalRuntime {
  spec: RuntimeSpawnSpec;
  stopping: boolean;
  status: RuntimeStatus;
  sessions: Set<string>;
  toolConfigs: Map<string, SessionToolConfig>;
  gate: ApprovalGate;
}

interface ActiveTurn {
  taskId: string;
  sessionId: string;
  runtimeId: string;
  loop: AgentLoop;
  cancelRequested: boolean;
  terminalEmitted: boolean;
  route: RequestRouteDiagnostic;
}

function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function endpointFor(format: ProviderFormat, apiBase: string): string | null {
  const base = apiBase.replace(/\/+$/u, "");
  if (!base) return null;
  if (format === "openai-chat") return `${base}/chat/completions`;
  if (format === "anthropic") {
    return base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  }
  return `${base}/responses`;
}

function parseApprovalPolicy(value: string | null | undefined): ApprovalPolicy {
  return value === "never" || value === "untrusted" || value === "on-request"
    ? value
    : "on-request";
}

function parseSandboxMode(value: string | null | undefined): SandboxMode {
  return value === "read-only" || value === "danger-full-access" || value === "workspace-write"
    ? value
    : "workspace-write";
}

function sha256(raw: string | Buffer): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export class OrbitKernelAdapter implements AgentKernel {
  private readonly runtimes = new Map<string, LogicalRuntime>();
  private readonly loops = new Map<string, AgentLoop>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly sessionChains = new Map<string, Promise<void>>();
  private readonly requestHistory: RequestRouteDiagnostic[] = [];
  private readonly emitterListeners = new Set<(event: AgentEvent) => void>();
  private readonly dataDir: string;
  private readonly homeDir: string;

  constructor(private readonly state: AppState, options: { homeDir?: string } = {}) {
    this.homeDir = options.homeDir ?? state.homeDir;
    this.dataDir = state.db.dataDir ?? path.join(this.homeDir, ".orbit");
  }

  getDataDir(): string {
    return this.dataDir;
  }

  sessionsDir(): string {
    return path.join(this.dataDir, "sessions");
  }

  sessionDir(sessionId: string): string {
    return path.join(this.sessionsDir(), sessionId);
  }

  subscribeEvents(): AsyncIterable<AgentEvent> & { close(): void } {
    const queue: AgentEvent[] = [];
    const waiters: Array<(value: IteratorResult<AgentEvent>) => void> = [];
    let closed = false;
    const listener = (event: AgentEvent) => {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: event, done: false });
      else queue.push(event);
    };
    this.emitterListeners.add(listener);
    const close = () => {
      if (closed) return;
      closed = true;
      this.emitterListeners.delete(listener);
      for (const waiter of waiters.splice(0)) {
        waiter({ value: undefined as never, done: true });
      }
    };
    return {
      close,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined as never, done: true });
          }
          return new Promise((resolve) => waiters.push(resolve));
        },
        return: () => {
          close();
          return Promise.resolve({ value: undefined as never, done: true });
        },
      }),
    };
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.emitterListeners) listener(event);
  }

  private getRuntime(runtimeId: string): LogicalRuntime {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) throw new Error(`not found: orbit runtime ${runtimeId}`);
    return runtime;
  }

  private loopFor(sessionId: string): AgentLoop {
    let loop = this.loops.get(sessionId);
    if (!loop) {
      loop = new AgentLoop({
        sessionId,
        sessionDir: this.sessionDir(sessionId),
        traceDir: traceDir(this.dataDir, sessionId),
        emit: (event) => this.emit(event),
      });
      this.loops.set(sessionId, loop);
    }
    return loop;
  }

  async start(spec: RuntimeSpawnSpec): Promise<KernelStartHandle> {
    const caps = kernelCapabilities();
    if (!caps.supported) {
      throw new Error(
        caps.reason ?? "当前平台暂不支持独立内核的沙箱执行",
      );
    }
    fs.mkdirSync(path.join(this.dataDir, "sessions"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(this.dataDir, "traces"), { recursive: true, mode: 0o700 });
    const runtimeId = spec.runtimeId;
    const gate = new ApprovalGate((request) => {
      this.emit({
        kind: "approval_requested",
        request: {
          approvalId: request.approvalId,
          runtimeId,
          sessionId: request.sessionId,
          taskId: request.taskId,
          kind: "commandExecution",
          summary: request.summary,
          detail: request.detail,
        },
      });
    });
    this.runtimes.set(runtimeId, {
      spec,
      stopping: false,
      status: "ready",
      sessions: new Set(),
      toolConfigs: new Map(),
      gate,
    });
    this.emit({
      kind: "runtime_status_changed",
      runtimeId,
      providerId: spec.providerId,
      configVersion: spec.configVersion,
      status: "ready",
      message: null,
    });
    return { runtimeId, processId: null };
  }

  async stop(runtimeId: string): Promise<void> {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) return;
    runtime.stopping = true;
    const affectedLoops = new Set<AgentLoop>();
    for (const sessionId of runtime.sessions) {
      const loop = this.loops.get(sessionId);
      if (loop) affectedLoops.add(loop);
    }
    for (const turn of this.activeTurns.values()) {
      if (turn.runtimeId !== runtimeId) continue;
      turn.cancelRequested = true;
      affectedLoops.add(turn.loop);
    }
    for (const loop of affectedLoops) loop.cancel();
    runtime.gate.clear();
    const deadline = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      timer.unref?.();
    });
    await Promise.race([
      Promise.all([...affectedLoops].map((loop) => loop.waitIdle())).then(() => undefined),
      deadline,
    ]);
    runtime.gate.clear();
    this.runtimes.delete(runtimeId);
    this.emit({
      kind: "runtime_status_changed",
      runtimeId,
      providerId: runtime.spec.providerId,
      configVersion: runtime.spec.configVersion,
      status: "stopped",
      message: null,
    });
  }

  private baseKernelConfig(
    runtime: LogicalRuntime,
    model?: string | null,
  ): KernelConfig {
    const format: ProviderFormat = isProviderFormat(runtime.spec.apiFormat)
      ? runtime.spec.apiFormat
      : "openai-responses";
    return {
      model:
        model ??
        runtime.spec.defaultModel ??
        runtime.spec.models[0]?.id ??
        "unknown",
      api_base: (runtime.spec.baseUrl ?? "").trim(),
      provider: format,
      apiKey: runtime.spec.apiKey ?? null,
      authMode:
        runtime.spec.authMode ??
        (format === "anthropic" ? "x-api-key" : "bearer"),
      headers: runtime.spec.headers,
      request_extra: runtime.spec.requestExtra ?? null,
    };
  }

  async createSession(runtimeId: string, req: CreateSessionReq): Promise<NativeSessionInfo> {
    const runtime = this.getRuntime(runtimeId);
    if (runtime.stopping) throw new Error("runtime stopped");
    const format = isProviderFormat(runtime.spec.apiFormat)
      ? runtime.spec.apiFormat
      : "openai-responses";
    const loop = this.loopFor(req.sessionId);
    loop.store.ensureDirs();
    loop.open(getProvider(format), this.baseKernelConfig(runtime, req.model));
    loop.setSessionSnapshot({
      providerFormat: format,
      cwd: req.cwd,
      model: req.model,
      approvalPolicy: parseApprovalPolicy(req.approvalPolicy),
      sandboxMode: parseSandboxMode(req.sandboxMode),
      writableRoots: req.writableRoots,
      developerInstructions: req.developerInstructions,
    });
    runtime.sessions.add(req.sessionId);
    return { nativeSessionId: req.sessionId };
  }

  async resumeSession(
    runtimeId: string,
    nativeSessionId: string,
  ): Promise<NativeSessionSnapshot> {
    return this.resumeSessionWithOptions(runtimeId, nativeSessionId, null, []);
  }

  async resumeSessionWithOptions(
    runtimeId: string,
    nativeSessionId: string,
    developerInstructions: string | null,
    writableRoots: string[],
  ): Promise<NativeSessionSnapshot> {
    const runtime = this.getRuntime(runtimeId);
    if (runtime.stopping) throw new Error("runtime stopped");
    const format = isProviderFormat(runtime.spec.apiFormat)
      ? runtime.spec.apiFormat
      : "openai-responses";
    const loop = this.loopFor(nativeSessionId);
    if (!loop.store.exists()) throw new MissingSessionError(nativeSessionId);
    loop.open(getProvider(format), this.baseKernelConfig(runtime));
    const updates: Partial<SessionConfigSnapshot> = {};
    if (developerInstructions && developerInstructions.trim()) {
      updates.developerInstructions = developerInstructions;
    }
    if (writableRoots.length > 0) updates.writableRoots = writableRoots;
    if (Object.keys(updates).length > 0) loop.setSessionSnapshot(updates);
    runtime.sessions.add(nativeSessionId);
    return { nativeSessionId, messages: [] };
  }

  sendTurn(runtimeId: string, req: SendTurnReq): Promise<TurnStarted> {
    const runtime = this.getRuntime(runtimeId);
    if (runtime.stopping) {
      throw new Error("runtime stopped");
    }
    const sessionId = req.sessionId;
    const loop = this.loopFor(sessionId);
    if (!loop.store.exists()) loop.store.ensureDirs();
    runtime.sessions.add(sessionId);
    const route = this.createRoute(runtime, req);
    this.requestHistory.push(route);
    while (this.requestHistory.length > 100) this.requestHistory.shift();
    const turn: ActiveTurn = {
      taskId: req.taskId,
      sessionId,
      runtimeId,
      loop,
      cancelRequested: false,
      terminalEmitted: false,
      route,
    };
    this.activeTurns.set(req.taskId, turn);
    const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.sessionChains.set(sessionId, chained);
    void (async () => {
      await previous;
      try {
        if (runtime.stopping) throw new Error("runtime stopped");
        if (turn.cancelRequested) {
          this.finalizeTurn(turn, "interrupted", null);
          return;
        }
        route.status = "running";
        const env = await this.buildTurnRuntime(runtime, req, loop);
        const result: TurnResult = await loop.runTurn(env, req.prompt);
        this.finalizeTurn(turn, result.status, result.errorMessage);
      } catch (error) {
        const message = redactSecrets(errorMessage(error));
        route.observedEndpoint = null;
        this.finalizeTurn(turn, "failed", message);
      } finally {
        this.activeTurns.delete(req.taskId);
        release();
        if (this.sessionChains.get(sessionId) === chained) {
          this.sessionChains.delete(sessionId);
        }
      }
    })();
    return Promise.resolve({ nativeTurnId: req.taskId });
  }

  private createRoute(runtime: LogicalRuntime, req: SendTurnReq): RequestRouteDiagnostic {
    const format = isProviderFormat(runtime.spec.apiFormat)
      ? runtime.spec.apiFormat
      : "openai-responses";
    const baseUrl = runtime.spec.baseUrl?.trim() ?? "";
    return {
      runtimeId: runtime.spec.runtimeId,
      sessionId: req.sessionId,
      taskId: req.taskId,
      nativeSessionId: req.sessionId,
      nativeTurnId: req.taskId,
      providerId: runtime.spec.providerId,
      configVersion: runtime.spec.configVersion,
      model: req.model ?? runtime.spec.defaultModel ?? runtime.spec.models[0]?.id ?? null,
      selectedBaseUrl: baseUrl ? safeUrl(baseUrl) : null,
      modelProvider: format,
      effectiveBaseUrl: baseUrl ? safeUrl(baseUrl) : null,
      endpoint: endpointFor(format, baseUrl),
      configSource: "kernel_config",
      observedEndpoint: null,
      status: "dispatching",
      startedAt: Date.now(),
      finishedAt: null,
    };
  }

  private finalizeTurn(
    turn: ActiveTurn,
    status: TaskStatus,
    errorMessageText: string | null,
  ): void {
    if (turn.terminalEmitted) return;
    turn.terminalEmitted = true;
    const safeError = errorMessageText ? redactSecrets(errorMessageText) : null;
    turn.route.status =
      status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed";
    turn.route.finishedAt = Date.now();
    this.emit({
      kind: "task_status_changed",
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      status,
      errorMessage: safeError,
    });
    this.emit({
      kind: "task_files_updated",
      sessionId: turn.sessionId,
      taskId: turn.taskId,
      files: [],
    });
  }

  private async buildTurnRuntime(
    runtime: LogicalRuntime,
    req: SendTurnReq,
    loop: AgentLoop,
  ): Promise<TurnRuntime> {
    const spec = runtime.spec;
    const format: ProviderFormat = isProviderFormat(spec.apiFormat)
      ? spec.apiFormat
      : "openai-responses";
    const baseUrl = (spec.baseUrl ?? "").trim();
    if (!baseUrl) {
      throw new Error(
        "provider error: 独立内核需要已配置 API 的供应商（Base URL 与凭据），请先在设置中选择或创建供应商",
      );
    }
    const model =
      req.model ??
      spec.defaultModel ??
      spec.models[0]?.id ??
      null;
    if (!model) {
      throw new Error("provider error: 独立内核需要选择模型，请先配置供应商模型");
    }
    const settings = this.state.db.loadSettings();
    const kernelSettings = settings.kernel ?? {};
    const session = this.state.db.getSession(req.sessionId);
    const workspace = session?.workspaceId
      ? this.state.db.getWorkspace(session.workspaceId)
      : null;
    const cwd =
      workspace?.rootPath ??
      (session?.ownerKind === "bot" ? this.state.botWorkspacePath() : loop.config.cwd) ??
      process.cwd();
    fs.mkdirSync(cwd, { recursive: true });
    let staticContext: Awaited<ReturnType<AppState["staticServer"]["agentContext"]>> = null;
    try {
      staticContext = await this.state.staticServer.agentContext();
    } catch {
      staticContext = null;
    }
    const envOverrides = {
      ...(spec.envOverrides ?? {}),
      ...((staticContext?.envOverrides as Record<string, string> | undefined) ?? {}),
    };
    const resolvedPrompts = resolveEffectivePromptConfig(kernelSettings);
    const toolConfig = runtime.toolConfigs.get(req.sessionId);
    const scope = toolConfig?.scope;
    const toolInstructions = scope
      ? sessionToolInstructions(
          req.sessionId,
          workspace?.name ?? "Bot 工作区",
          scope.botCoordinator,
          scope.taskSession,
          scope.reportOnly,
          resolvedPrompts.botPolicies,
        )
      : "";
    const derivedInstructions = [
      staticContext?.developerInstructions ?? null,
      toolInstructions || null,
    ]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n");
    const baseInstructions =
      toolConfig?.instructions ?? (derivedInstructions || null);
    const progressUpdates = resolvedPrompts.progressUpdates;
    const systemPrompt = buildSystemPrompt({
      systemPrompt: resolvedPrompts.systemPrompt,
      customInstructions: resolvedPrompts.customInstructions,
      baseInstructions,
      progressUpdates,
      progressPrompt: resolvedPrompts.progressPrompt,
      platform: process.platform,
    });
    const modelMeta = spec.models.find((item) => item.id === model);
    const contextWindow =
      (typeof modelMeta?.contextWindow === "number" && modelMeta.contextWindow > 0
        ? modelMeta.contextWindow
        : null) ??
      contextWindowFor(model);
    const approvalPolicy = parseApprovalPolicy(req.approvalPolicy ?? settings.approvalPolicy);
    const sandboxMode = parseSandboxMode(req.sandboxMode ?? settings.sandboxMode);
    const writableRoots = [
      ...new Set(
        [cwd, ...(req.writableRoots ?? [])]
          .filter(Boolean)
          .map((value) => path.resolve(value)),
      ),
    ];
    const deniedWriteRoots = [path.resolve(this.dataDir)];
    const transportConfig = (() => {
      const specTransport =
        (spec as unknown as { transport?: KernelConfig["transport"] }).transport ?? {};
      const merged: NonNullable<KernelConfig["transport"]> = { ...specTransport };
      if (kernelSettings.proxyUrl) merged.proxy = kernelSettings.proxyUrl;
      if (kernelSettings.noProxy) merged.noProxy = kernelSettings.noProxy;
      if (kernelSettings.caCert) merged.caCert = kernelSettings.caCert;
      return Object.keys(merged).length > 0 ? merged : undefined;
    })();
    const cfg: KernelConfig = {
      model,
      api_base: baseUrl,
      provider: format,
      apiKey: spec.apiKey ?? null,
      authMode:
        spec.authMode ?? (format === "anthropic" ? "x-api-key" : "bearer"),
      headers: spec.headers ? { ...spec.headers } : undefined,
      resolveAuth: spec.oauth
        ? async (forceRefresh = false) => {
            const fresh = await this.state.resolveFreshProviderAuth(
              spec.providerId,
              spec.oauth,
              { forceRefresh, transport: transportConfig },
            );
            if (fresh) {
              spec.apiKey = fresh.apiKey;
              if (Object.keys(fresh.headers).length > 0) {
                spec.headers = { ...(spec.headers ?? {}), ...fresh.headers };
              }
            }
            return fresh;
          }
        : undefined,
      reasoning_effort: req.reasoningEffort ?? loop.config.reasoningEffort ?? settings.defaultReasoningEffort,
      reasoning_summary: format === "openai-responses" ? "auto" : undefined,
      max_output_tokens: null,
      parallel_tool_calls: true,
      stream: true,
      prompt_cache_key: true,
      keep_reasoning_items: true,
      send_reasoning: "auto",
      request_extra: sanitizeRequestExtra(spec.requestExtra, new Set()),
      workdir: cwd,
      context_window: contextWindow,
      bash_timeout_s: 120,
      tool_output_max_chars: 40000,
      status_line: true,
      max_turns: 1000,
      max_cost_usd: null,
      compaction: {
        enabled: kernelSettings.autoCompact === true,
        threshold_tokens:
          kernelSettings.compactThresholdTokens ??
          modelMeta?.autoCompactTokenLimit ??
          null,
        keep_recent_tokens: kernelSettings.keepRecentTokens ?? 20000,
      },
      shell_environment_policy:
        (kernelSettings.shellEnvironmentPolicy as KernelConfig["shell_environment_policy"]) ?? {
          inherit: "all",
          ignore_default_excludes: false,
        },
      progress_updates: progressUpdates,
      stream_idle_timeout_ms: kernelSettings.streamIdleTimeoutMs ?? 300000,
      connect_timeout_ms: kernelSettings.connectTimeoutMs,
      first_byte_timeout_ms: kernelSettings.firstByteTimeoutMs,
      request_timeout_ms: kernelSettings.requestTimeoutMs,
      request_max_retries: kernelSettings.requestMaxRetries ?? 4,
      stream_max_retries: kernelSettings.streamMaxRetries ?? 5,
      approvalPolicy,
      sandboxMode,
      writableRoots,
      envOverrides,
      networkAccess: kernelSettings.networkAccess === true,
      sessionId: req.sessionId,
      transport: transportConfig,
    };
    const webSearchSettings = normalizeWebSearchSettings(kernelSettings.webSearch);
    const webSearchApiKey =
      webSearchSettings.enabled && !scope?.reportOnly
        ? this.state.resolveWebSearchKey(
            webSearchSettings.provider,
            webSearchSettings.endpoint,
          ).apiKey
        : null;
    const toolRegistry = new ToolRegistry({
      sessionId: req.sessionId,
      runtimeId: runtime.spec.runtimeId,
      taskId: req.taskId,
      cwd,
      sandboxMode,
      approvalPolicy,
      writableRoots,
      deniedWriteRoots,
      networkAccess: kernelSettings.networkAccess === true,
      envOverrides,
      shellEnvironmentPolicy: cfg.shell_environment_policy,
      outputDir: loop.store.outputDir,
      turn: () => loop.meta.turn,
      signal: () => loop.currentSignal(),
      approvalGate: runtime.gate,
      toolOutputMaxChars: 40000,
      processRecordDir: path.join(loop.store.stateDir, "children"),
      webSearch: webSearchApiKey
        ? {
            apiKey: webSearchApiKey,
            provider: webSearchSettings.provider,
            maxResults: webSearchSettings.maxResults,
            timeoutMs: webSearchSettings.timeoutMs,
            endpoint: webSearchSettings.endpoint,
            transport: transportConfig,
            connectTimeoutMs: kernelSettings.connectTimeoutMs,
          }
        : undefined,
      orbit: scope
        ? {
            visibility: scope,
            execute: async (name, args) => {
              const mod = await import("../bot/session-tool-service");
              return mod.executeTool(this.state, scope, name, args);
            },
          }
        : undefined,
    });
    // The registry needs the live turn signal. runTurn sets loop's controller;
    // pass a provider that reads the loop's current controller via a proxy
    // signal is wired in runTurn below. Here we use an adaptor signal set by
    // ToolRegistry `signal` option; replace with loop controller signal accessor.
    const runtimeEnv: TurnRuntime = {
      runtimeId: runtime.spec.runtimeId,
      taskId: req.taskId,
      provider: getProvider(format),
      cfg,
      cwd,
      dataDir: this.dataDir,
      homeDir: this.homeDir,
      writableRoots,
      deniedWriteRoots,
      approvalPolicy,
      sandboxMode,
      developerInstructions: staticContext?.developerInstructions ?? null,
      systemPrompt,
      attachments: req.attachments ?? [],
      toolRegistry,
      approvalGate: runtime.gate,
      emit: (event) => this.emit(event),
    };
    return runtimeEnv;
  }

  async interruptTurn(runtimeId: string, nativeTurnId: string): Promise<void> {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) return;
    const turn = this.activeTurns.get(nativeTurnId);
    if (!turn) return;
    turn.cancelRequested = true;
    if (turn.loop.isBusy()) {
      turn.loop.cancel();
    }
  }

  async respondApproval(runtimeId: string, req: ApprovalDecision): Promise<boolean> {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) return false;
    return runtime.gate.respond(req.approvalId, req.decision);
  }

  async listModels(runtimeId: string): Promise<ProviderModel[]> {
    const runtime = this.getRuntime(runtimeId);
    return runtime.spec.models.map((model) => ({ ...model }));
  }

  async forkAtTurn(
    runtimeId: string,
    nativeSessionId: string,
    lastTurnId: string,
    cwd: string,
    model: string | null,
  ): Promise<string> {
    const runtime = this.getRuntime(runtimeId);
    if (runtime.stopping) throw new Error("runtime stopped");
    const sourceDir = this.sessionDir(nativeSessionId);
    const sourceStore = new TranscriptStore(sourceDir, nativeSessionId);
    if (!sourceStore.exists()) throw new MissingSessionError(nativeSessionId);
    const forkSource = TranscriptStore.readForkSource(sourceStore, lastTurnId);
    const sourceMeta = forkSource.meta;
    const sourceConfig = sourceStore.readConfig();
    const srcFormat: ProviderFormat =
      forkSource.format ??
      sourceConfig?.providerFormat ??
      "openai-responses";
    const dstFormat: ProviderFormat = isProviderFormat(runtime.spec.apiFormat)
      ? runtime.spec.apiFormat
      : "openai-responses";
    const { items, converted } = AgentLoop.convertForFork(
      forkSource.items,
      srcFormat,
      dstFormat,
    );
    const forkId = uuid();
    const pendingRoot = path.join(this.sessionsDir(), ".pending");
    const tempDir = path.join(pendingRoot, forkId);
    const finalDir = this.sessionDir(forkId);
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    const opId = `fork:${forkId}`;
    try {
      const boundary = sourceMeta.turnBoundaries[lastTurnId];
      const meta: SessionMeta = {
        ...defaultMeta(forkId),
        session_id: forkId,
        generation: boundary.generation,
        generations: {},
        turnBoundaries: {},
      };
      if (converted) {
        // Conversion can change item counts; old boundaries no longer map reliably.
      } else {
        for (const [taskId, entry] of Object.entries(sourceMeta.turnBoundaries)) {
          if (entry.generation === boundary.generation) {
            if (entry.endIndex <= items.length) {
              meta.turnBoundaries[taskId] = { ...entry };
            }
          } else if (entry.generation < boundary.generation) {
            const manifest = sourceMeta.generations[String(entry.generation)];
            if (!manifest) continue;
            const srcFile = path.join(sourceDir, manifest.file);
            const raw = fs.readFileSync(srcFile);
            if (sha256(raw) !== manifest.sha) {
              throw new Error(
                `分支所需的上下文归档（generation ${entry.generation}）校验失败，无法创建分支`,
              );
            }
            const dest = path.join(tempDir, manifest.file);
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            fs.writeFileSync(dest, raw, { mode: 0o600 });
            meta.generations[String(entry.generation)] = { ...manifest };
            meta.turnBoundaries[taskId] = { ...entry };
          }
        }
      }
      const config: SessionConfigSnapshot = {
        ...(sourceConfig ?? {
          providerFormat: dstFormat,
          model: null,
          reasoningEffort: null,
          cwd,
          approvalPolicy: "on-request",
          sandboxMode: "workspace-write",
          writableRoots: [],
          developerInstructions: null,
          updatedAt: Date.now(),
        }),
        providerFormat: dstFormat,
        model: model ?? sourceConfig?.model ?? null,
        cwd: cwd || sourceConfig?.cwd || process.cwd(),
        updatedAt: Date.now(),
      };
      const transcriptRaw = `${JSON.stringify({ items }, null, 1)}\n`;
      meta.transcript_sha = sha256(transcriptRaw);
      const metaRaw = `${JSON.stringify(meta, null, 1)}\n`;
      const configRaw = `${JSON.stringify(config, null, 1)}\n`;
      fs.writeFileSync(path.join(tempDir, "transcript.json"), transcriptRaw, { mode: 0o600 });
      fs.writeFileSync(path.join(tempDir, "config.json"), configRaw, { mode: 0o600 });
      fs.mkdirSync(path.join(tempDir, ".state"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(tempDir, ".state", "meta.json"), metaRaw, { mode: 0o600 });
      fs.copyFileSync(
        path.join(tempDir, "transcript.json"),
        path.join(tempDir, ".state", "transcript.last_good.json"),
      );
      const manifest = {
        sessionId: forkId,
        sourceSessionId: nativeSessionId,
        turnId: lastTurnId,
        items: items.length,
        transcriptSha: meta.transcript_sha,
      };
      fs.writeFileSync(
        path.join(tempDir, "manifest.json"),
        `${JSON.stringify(manifest, null, 1)}\n`,
        { mode: 0o600 },
      );
      this.state.db.insertSessionOperation(opId, "fork", forkId, {
        sourceSessionId: nativeSessionId,
        turnId: lastTurnId,
        engine: "orbit",
      });
      fs.renameSync(tempDir, finalDir);
      return forkId;
    } catch (error) {
      this.state.db.deleteSessionOperation(opId);
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  }

  configureSessionTools(
    runtimeId: string,
    sessionKey: string,
    config: unknown,
  ): unknown {
    const runtime = this.getRuntime(runtimeId);
    const value =
      config && typeof config === "object" && !Array.isArray(config)
        ? (config as SessionToolConfig)
        : {};
    runtime.toolConfigs.set(sessionKey, value);
    return { handle: sessionKey, runtimeId };
  }

  requestDiagnostics(sessionId: string | null): RequestRouteDiagnostic[] {
    const out: RequestRouteDiagnostic[] = [];
    for (let index = this.requestHistory.length - 1; index >= 0; index -= 1) {
      const route = this.requestHistory[index];
      if (sessionId && route.sessionId !== sessionId && route.nativeSessionId !== sessionId) {
        continue;
      }
      out.push({ ...route });
      if (out.length >= 20) break;
    }
    return out;
  }

  runtimeProcessId(_runtimeId: string): number | null {
    return null;
  }

  /** Stop all logical runtimes (called during shutdown). */
  async stopAll(): Promise<void> {
    await Promise.all([...this.runtimes.keys()].map((runtimeId) => this.stop(runtimeId)));
  }
}
