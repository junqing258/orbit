import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";

import type {
  ApprovalDecision,
  ApprovalRequestPayload,
  CreateSessionReq,
  MessageItem,
  NativeSessionInfo,
  NativeSessionSnapshot,
  ProviderModel,
  RequestRouteDiagnostic,
  RuntimeSpawnSpec,
  RuntimeStatus,
  SendTurnReq,
  StreamDelta,
  TaskStatus,
  TokenUsagePayload,
  TurnStarted,
} from "../types";
import { redactSecrets, uuid } from "../util";
import {
  observeNotification,
  observedUrl,
  safeUrl,
  threadRouteFromDefinition,
  type ThreadRoute,
} from "./diagnostics";
import {
  resolveCodexHome,
  writeRuntimeModelCatalog,
  type RuntimeModelCatalog,
} from "./model-catalog";
import { codexPathEnvironment } from "./detect";

const ORBIT_MODEL_PROVIDER = "orbit_session";
const ORBIT_API_KEY_ENV = "ORBIT_PROVIDER_API_KEY";
const REQUEST_TIMEOUT_MS = 30_000;

export class OrbitProtocolError extends Error {
  readonly payload: string;
  constructor(payload: string) {
    super(payload);
    this.name = "OrbitProtocolError";
    this.payload = payload;
  }
}

export type AgentEvent =
  | { kind: "session_title_updated"; sessionId: string; title: string }
  | { kind: "stream_delta"; delta: StreamDelta }
  | { kind: "item_upsert"; item: MessageItem }
  | { kind: "approval_requested"; request: ApprovalRequestPayload }
  | { kind: "token_usage_updated"; usage: TokenUsagePayload }
  | {
      kind: "task_status_changed";
      sessionId: string;
      taskId: string;
      status: TaskStatus;
      errorMessage: string | null;
    }
  | {
      kind: "runtime_status_changed";
      runtimeId: string;
      providerId: string;
      configVersion: string;
      status: RuntimeStatus;
      message: string | null;
    }
  | {
      kind: "task_files_updated";
      sessionId: string;
      taskId: string;
      files: unknown[];
    };

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface RuntimeProcess {
  spec: RuntimeSpawnSpec;
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, PendingRequest>;
  pendingApprovals: Map<string, unknown>;
  turnThreads: Map<string, string>;
  sessionToolConfigs: Map<string, unknown>;
  nextRpcId: number;
  threadRoutes: Map<string, ThreadRoute>;
  modelCatalog: RuntimeModelCatalog | null;
  stopping: boolean;
}

interface ReasoningBuffer {
  summary: Map<number, string>;
  content: Map<number, string>;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isOfficialOpenAiUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return false;
    if (url.hostname !== "api.openai.com") return false;
    if ((url.port || "443") !== "443") return false;
    return ["", "/v1"].includes(url.pathname.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}

function hasProviderOverride(spec: RuntimeSpawnSpec): boolean {
  return Boolean(spec.baseUrl && spec.baseUrl.trim().length > 0);
}

function providerConfig(spec: RuntimeSpawnSpec): JsonObject {
  const baseUrl = spec.baseUrl?.trim() ?? "";
  const hasKey = Boolean(spec.apiKey && spec.apiKey.trim().length > 0);
  const managedAuth = isOfficialOpenAiUrl(baseUrl) && !hasKey;
  const config: JsonObject = {
    name: "Orbit",
    wire_api: "responses",
    requires_openai_auth: managedAuth,
  };
  if (!managedAuth) config.base_url = baseUrl;
  if (hasKey) config.env_key = ORBIT_API_KEY_ENV;
  return config;
}

function turnSandboxPolicy(mode: string, writableRoots: string[]): unknown {
  switch (mode) {
    case "read-only":
      return { type: "readOnly", networkAccess: false };
    case "workspace-write":
      return {
        type: "workspaceWrite",
        writableRoots,
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    case "danger-full-access":
      return { type: "dangerFullAccess" };
    default:
      throw new OrbitProtocolError(`unsupported sandbox mode: ${mode}`);
  }
}

function omitNullConfigFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitNullConfigFields);
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      if (child !== null) out[key] = omitNullConfigFields(child);
    }
    return out;
  }
  return value;
}

function isActiveWriterError(error: unknown): boolean {
  if (!(error instanceof OrbitProtocolError)) return false;
  try {
    const payload = JSON.parse(error.payload) as JsonObject;
    return (
      Number(payload.code) === -32600 &&
      typeof payload.message === "string" &&
      payload.message.includes("already has an active writer")
    );
  } catch {
    return false;
  }
}

export function isMissingThreadError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    message.includes("thread not found") ||
    message.includes("no rollout found for thread id")
  );
}

function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return JSON.stringify(value);
}

function hasReasoningText(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(hasReasoningText);
  if (isObject(value)) {
    return hasReasoningText(value.text) || hasReasoningText(value.content);
  }
  return false;
}

function readU64(source: unknown, key: string): number {
  if (!isObject(source)) return 0;
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function validateForkBoundary(response: unknown, expectedTurn: string): void {
  const thread = isObject(response) ? response.thread : undefined;
  const turns = isObject(thread) ? thread.turns : undefined;
  const last = Array.isArray(turns) ? turns[turns.length - 1] : undefined;
  if (
    !isObject(last) ||
    last.id !== expectedTurn ||
    last.status === "inProgress"
  ) {
    throw new OrbitProtocolError(
      "当前 Codex 未返回指定轮次的分支，请升级 Codex 后重试",
    );
  }
}

export class CodexAppServerAdapter {
  private readonly runtimes = new Map<string, RuntimeProcess>();
  private readonly emitter = new EventEmitter();
  private readonly requestHistory: RequestRouteDiagnostic[] = [];

  constructor() {
    this.emitter.setMaxListeners(64);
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
    this.emitter.on("event", listener);
    const close = () => {
      if (closed) return;
      closed = true;
      this.emitter.off("event", listener);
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
    this.emitter.emit("event", event);
  }

  private getRuntime(runtimeId: string): RuntimeProcess {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) {
      throw new Error(`not found: codex runtime ${runtimeId}`);
    }
    return runtime;
  }

  private rpcCall(runtime: RuntimeProcess, method: string, params: unknown): Promise<unknown> {
    const id = runtime.nextRpcId;
    runtime.nextRpcId += 1;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        runtime.pending.delete(id);
        reject(new OrbitProtocolError(`RPC timeout calling ${method}`));
      }, REQUEST_TIMEOUT_MS);
      runtime.pending.set(id, { resolve, reject, timer });
      try {
        runtime.child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (error) {
        clearTimeout(timer);
        runtime.pending.delete(id);
        reject(new Error(`codex stdin channel closed: ${String(error)}`));
      }
    });
  }

  private sendRaw(runtime: RuntimeProcess, payload: unknown): void {
    runtime.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async defaultProviderConfig(
    runtime: RuntimeProcess,
    cwd: string | null,
  ): Promise<{ provider: string; definition: JsonObject }> {
    const response = (await this.rpcCall(runtime, "config/read", {
      cwd,
      includeLayers: false,
    })) as JsonObject;
    const config = isObject(response.config) ? response.config : {};
    const provider =
      typeof config.model_provider === "string" ? config.model_provider : "openai";
    const providers = isObject(config.model_providers) ? config.model_providers : {};
    const definition = providers[provider];
    if (isObject(definition)) {
      return {
        provider,
        definition: omitNullConfigFields(definition) as JsonObject,
      };
    }
    if (provider === "openai") {
      const baseUrl =
        typeof config.openai_base_url === "string"
          ? config.openai_base_url
          : "https://api.openai.com/v1";
      return {
        provider,
        definition: {
          name: "OpenAI",
          base_url: baseUrl,
          wire_api: "responses",
          requires_openai_auth: true,
        },
      };
    }
    throw new OrbitProtocolError(
      "无法解析默认环境的供应商配置，请在 Orbit 中显式选择供应商",
    );
  }

  async start(spec: RuntimeSpawnSpec): Promise<{ runtimeId: string; processId: number | null }> {
    const args = ["app-server", "--stdio"];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: codexPathEnvironment(spec.executablePath),
    };
    if (spec.baseUrl && spec.baseUrl.trim().length > 0) {
      env.OPENAI_BASE_URL = spec.baseUrl.trim();
    }
    if (spec.apiKey && spec.apiKey.trim().length > 0) {
      env.OPENAI_API_KEY = spec.apiKey.trim();
    }
    for (const [key, value] of Object.entries(spec.envOverrides)) {
      env[key] = value;
    }

    const override = hasProviderOverride(spec);
    if (override) {
      const config = providerConfig(spec);
      if (config.requires_openai_auth === true) {
        delete env.OPENAI_BASE_URL;
      }
      const key = spec.apiKey?.trim();
      if (key) env[ORBIT_API_KEY_ENV] = key;
      else delete env[ORBIT_API_KEY_ENV];
      args.push("-c", `model_provider="${ORBIT_MODEL_PROVIDER}"`);
      for (const [configKey, value] of Object.entries(config)) {
        args.push(
          "-c",
          `model_providers.${ORBIT_MODEL_PROVIDER}.${configKey}=${tomlValue(value)}`,
        );
      }
    }

    const codexHome = resolveCodexHome(spec.envOverrides);
    const modelCatalog = writeRuntimeModelCatalog(spec.runtimeId, spec.models, codexHome);
    if (modelCatalog) {
      args.push(
        "-c",
        `model_catalog_json=${JSON.stringify(modelCatalog.pathString())}`,
      );
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(spec.executablePath, args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      modelCatalog?.cleanup();
      throw new Error(
        `failed to spawn codex app-server (${spec.executablePath}): ${String(error)}`,
      );
    }

    const runtime: RuntimeProcess = {
      spec,
      child,
      pending: new Map(),
      pendingApprovals: new Map(),
      turnThreads: new Map(),
      sessionToolConfigs: new Map(),
      nextRpcId: 1,
      threadRoutes: new Map(),
      modelCatalog,
      stopping: false,
    };

    child.stderr.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim().length > 0) {
          console.debug(`codex [${spec.runtimeId}] stderr: ${redactSecrets(line)}`);
        }
      }
    });

    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const reasoning = new Map<string, ReasoningBuffer>();
    reader.on("line", (line) => {
      if (line.trim().length === 0) return;
      let message: JsonObject;
      try {
        const parsed = JSON.parse(line);
        if (!isObject(parsed)) throw new Error("non-object");
        message = parsed;
      } catch (error) {
        console.warn(
          `codex [${spec.runtimeId}] non-json stdout: ${redactSecrets(line)} (${String(error)})`,
        );
        return;
      }
      observeNotification(this.requestHistory, spec.runtimeId, message);
      this.handleIncoming(runtime, message, reasoning);
    });

    const cleanup = () => {
      if (runtime.stopping) {
        runtime.modelCatalog?.cleanup();
        return;
      }
      for (const route of this.requestHistory) {
        if (route.runtimeId === spec.runtimeId && route.finishedAt === null) {
          route.status = "failed";
          route.finishedAt = Date.now();
        }
      }
      for (const pending of runtime.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("codex app-server exited unexpectedly"));
      }
      runtime.pending.clear();
      this.runtimes.delete(spec.runtimeId);
      runtime.modelCatalog?.cleanup();
      this.emit({
        kind: "runtime_status_changed",
        runtimeId: spec.runtimeId,
        providerId: spec.providerId,
        configVersion: spec.configVersion,
        status: "failed",
        message: "Codex App Server 进程已退出",
      });
    };
    child.on("close", cleanup);
    child.on("error", (error) => {
      console.error(`codex [${spec.runtimeId}] spawn error: ${String(error)}`);
      cleanup();
    });

    this.runtimes.set(spec.runtimeId, runtime);

    try {
      await this.rpcCall(runtime, "initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: {
          name: "orbit",
          title: "Orbit Desktop",
          version: "0.0.1",
        },
      });
    } catch (error) {
      await this.stop(spec.runtimeId);
      throw error;
    }
    this.sendRaw(runtime, { jsonrpc: "2.0", method: "initialized", params: {} });
    this.emit({
      kind: "runtime_status_changed",
      runtimeId: spec.runtimeId,
      providerId: spec.providerId,
      configVersion: spec.configVersion,
      status: "ready",
      message: null,
    });
    return {
      runtimeId: spec.runtimeId,
      processId: child.pid ?? null,
    };
  }

  async stop(runtimeId: string): Promise<void> {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) return;
    runtime.stopping = true;
    this.runtimes.delete(runtimeId);
    for (const pending of runtime.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("codex runtime stopped"));
    }
    runtime.pending.clear();
    try {
      const pid = runtime.child.pid;
      if (pid && process.platform !== "win32") {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          runtime.child.kill("SIGKILL");
        }
      } else {
        runtime.child.kill("SIGKILL");
      }
    } catch {
      // Process already exited.
    }
    runtime.modelCatalog?.cleanup();
    this.emit({
      kind: "runtime_status_changed",
      runtimeId,
      providerId: runtime.spec.providerId,
      configVersion: runtime.spec.configVersion,
      status: "stopped",
      message: null,
    });
  }

  async createSession(runtimeId: string, req: CreateSessionReq): Promise<NativeSessionInfo> {
    const runtime = this.getRuntime(runtimeId);
    const config: JsonObject = {};
    if (hasProviderOverride(runtime.spec)) {
      config[`model_providers.${ORBIT_MODEL_PROVIDER}`] = providerConfig(runtime.spec);
    }
    if (req.writableRoots.length > 0) {
      config["sandbox_workspace_write.writable_roots"] = req.writableRoots;
    }
    if (runtime.modelCatalog) {
      config.model_catalog_json = runtime.modelCatalog.pathString();
    }
    const tools = runtime.sessionToolConfigs.get(req.sessionId);
    if (isObject(tools)) Object.assign(config, tools);
    config["features.multi_agent"] = true;
    config["agents.enabled"] = true;

    const params: JsonObject = {
      cwd: req.cwd,
      model: req.model,
      modelProvider: hasProviderOverride(runtime.spec)
        ? ORBIT_MODEL_PROVIDER
        : null,
      config: Object.keys(config).length > 0 ? config : null,
      approvalPolicy: req.approvalPolicy,
      sandbox: req.sandboxMode,
    };
    const instructions = req.developerInstructions?.trim();
    if (instructions) params.developerInstructions = instructions;

    const response = (await this.rpcCall(runtime, "thread/start", params)) as JsonObject;
    const thread = isObject(response.thread) ? response.thread : null;
    const nativeId =
      (thread && typeof thread.id === "string" ? thread.id : null) ??
      (typeof response.threadId === "string" ? response.threadId : null) ??
      (typeof response.id === "string" ? response.id : null);
    if (!nativeId) {
      throw new OrbitProtocolError(`missing thread id in response: ${JSON.stringify(response)}`);
    }

    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000));
    const resolved = await Promise.race([
      this.defaultProviderConfig(runtime, req.cwd).catch(() => null),
      timeout,
    ]);
    if (resolved) {
      runtime.threadRoutes.set(
        nativeId,
        threadRouteFromDefinition(resolved.provider, resolved.definition, "codex_config"),
      );
    }
    return { nativeSessionId: nativeId };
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
    let provider: string;
    let cwd: string | null;
    try {
      const response = (await this.rpcCall(runtime, "thread/read", {
        threadId: nativeSessionId,
        includeTurns: false,
      })) as JsonObject;
      const thread = isObject(response.thread) ? response.thread : {};
      if (typeof thread.modelProvider !== "string") {
        throw new OrbitProtocolError("missing model provider in thread/read response");
      }
      provider = thread.modelProvider;
      cwd = typeof thread.cwd === "string" ? thread.cwd : null;
    } catch (error) {
      if (!(error instanceof OrbitProtocolError)) throw error;
      let parsed: JsonObject = {};
      try {
        const value = JSON.parse(error.payload);
        if (isObject(value)) parsed = value;
      } catch {
        parsed = {};
      }
      const data = isObject(parsed.data) ? parsed.data : {};
      if (
        data.type === "modelProviderNotConfigured" &&
        typeof data.modelProvider === "string"
      ) {
        provider = data.modelProvider;
        cwd = null;
      } else {
        throw error;
      }
    }

    const selected = hasProviderOverride(runtime.spec)
      ? {
          provider: ORBIT_MODEL_PROVIDER,
          definition: providerConfig(runtime.spec),
        }
      : await this.defaultProviderConfig(runtime, cwd);
    const instructions = developerInstructions?.trim() || null;
    const mustFork = provider === "openai" && selected.provider !== "openai";
    if (mustFork) provider = ORBIT_MODEL_PROVIDER;

    const config: JsonObject = {};
    if (provider !== "openai") {
      config[`model_providers.${provider}`] = selected.definition;
    }
    if (writableRoots.length > 0) {
      config["sandbox_workspace_write.writable_roots"] = writableRoots;
    }
    if (runtime.modelCatalog) {
      config.model_catalog_json = runtime.modelCatalog.pathString();
    }
    const tools = runtime.sessionToolConfigs.get(nativeSessionId);
    if (isObject(tools)) Object.assign(config, tools);

    const params: JsonObject = {
      threadId: nativeSessionId,
      modelProvider: provider,
    };
    if (Object.keys(config).length > 0) params.config = config;
    if (instructions) params.developerInstructions = instructions;

    let fork = mustFork;
    if (!mustFork) {
      try {
        await this.rpcCall(runtime, "thread/resume", params);
      } catch (error) {
        if (isActiveWriterError(error)) {
          console.warn(
            `thread ${nativeSessionId} writer occupied; forking history to continue`,
          );
          fork = true;
        } else {
          throw error;
        }
      }
    }
    let attachedId = nativeSessionId;
    if (fork) {
      params.excludeTurns = true;
      const response = (await this.rpcCall(runtime, "thread/fork", params)) as JsonObject;
      const thread = isObject(response.thread) ? response.thread : null;
      if (!thread || typeof thread.id !== "string") {
        throw new OrbitProtocolError("missing thread id in fork response");
      }
      attachedId = thread.id;
    }
    runtime.threadRoutes.set(
      attachedId,
      threadRouteFromDefinition(provider, selected.definition, "thread_override"),
    );
    if (fork) {
      const toolsConfig = runtime.sessionToolConfigs.get(nativeSessionId);
      if (toolsConfig !== undefined) {
        runtime.sessionToolConfigs.set(attachedId, toolsConfig);
      }
    }
    return { nativeSessionId: attachedId, messages: [] };
  }

  async sendTurn(runtimeId: string, req: SendTurnReq): Promise<TurnStarted> {
    const runtime = this.getRuntime(runtimeId);
    const threadRoute = runtime.threadRoutes.get(req.nativeSessionId) ?? null;
    {
      const index = this.requestHistory.findIndex(
        (entry) => entry.taskId === req.taskId && entry.runtimeId === runtimeId,
      );
      if (index >= 0) this.requestHistory.splice(index, 1);
      this.requestHistory.push({
        runtimeId,
        sessionId: req.sessionId,
        taskId: req.taskId,
        nativeSessionId: req.nativeSessionId,
        nativeTurnId: null,
        providerId: runtime.spec.providerId,
        configVersion: runtime.spec.configVersion,
        model: req.model,
        selectedBaseUrl: runtime.spec.baseUrl ? safeUrl(runtime.spec.baseUrl) : null,
        modelProvider: threadRoute?.modelProvider ?? null,
        effectiveBaseUrl: threadRoute?.baseUrl ?? null,
        endpoint: threadRoute?.endpoint ?? null,
        configSource: threadRoute?.source ?? "unavailable",
        observedEndpoint: null,
        status: "dispatching",
        startedAt: Date.now(),
        finishedAt: null,
      });
      while (this.requestHistory.length > 100) this.requestHistory.shift();
    }

    const inputItems: unknown[] = [];
    if (req.prompt.length > 0 || req.attachments.length === 0) {
      inputItems.push({ type: "text", text: req.prompt });
    }
    for (const attachment of req.attachments) {
      if (attachment.kind === "image") {
        inputItems.push({ type: "localImage", path: attachment.path });
      } else if (attachment.kind === "skill") {
        inputItems.push({
          type: "skill",
          name: attachment.name,
          path: attachment.path,
        });
      } else {
        inputItems.push({
          type: "mention",
          name: attachment.name,
          path: attachment.path,
        });
      }
    }
    const params: JsonObject = {
      threadId: req.nativeSessionId,
      input: inputItems,
      model: req.model,
      effort: req.reasoningEffort,
      summary: "auto",
    };
    if (req.approvalPolicy) params.approvalPolicy = req.approvalPolicy;
    if (req.sandboxMode) {
      params.sandboxPolicy = turnSandboxPolicy(req.sandboxMode, req.writableRoots);
    }

    let response: unknown;
    try {
      response = await this.rpcCall(runtime, "turn/start", params);
    } catch (error) {
      const failedRoute = [...this.requestHistory]
        .reverse()
        .find(
          (entry) => entry.taskId === req.taskId && entry.runtimeId === runtimeId,
        );
      if (failedRoute) {
        failedRoute.status = "failed";
        failedRoute.finishedAt = Date.now();
        failedRoute.observedEndpoint = observedUrl(
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
    const responseObject = isObject(response) ? response : {};
    const turn = isObject(responseObject.turn) ? responseObject.turn : null;
    const turnId =
      (turn && typeof turn.id === "string" ? turn.id : null) ??
      (typeof responseObject.turnId === "string" ? responseObject.turnId : null) ??
      req.taskId;

    const runningRoute = [...this.requestHistory]
      .reverse()
      .find(
        (entry) => entry.taskId === req.taskId && entry.runtimeId === runtimeId,
      );
    if (runningRoute) {
      runningRoute.nativeTurnId = turnId;
      if (runningRoute.finishedAt === null) runningRoute.status = "running";
    }
    runtime.turnThreads.set(turnId, req.nativeSessionId);
    return { nativeTurnId: turnId };
  }

  async interruptTurn(runtimeId: string, nativeTurnId: string): Promise<void> {
    const runtime = this.getRuntime(runtimeId);
    const threadId = runtime.turnThreads.get(nativeTurnId) ?? null;
    const params = threadId
      ? { threadId, turnId: nativeTurnId }
      : { turnId: nativeTurnId };
    await this.rpcCall(runtime, "turn/interrupt", params);
  }

  async respondApproval(runtimeId: string, req: ApprovalDecision): Promise<void> {
    const runtime = this.getRuntime(runtimeId);
    if (!runtime.pendingApprovals.has(req.approvalId)) {
      throw new Error(`not found: approval ${req.approvalId}`);
    }
    const rpcId = runtime.pendingApprovals.get(req.approvalId);
    runtime.pendingApprovals.delete(req.approvalId);
    const decision =
      req.decision === "accept"
        ? "accept"
        : req.decision === "accept_for_session"
          ? "acceptForSession"
          : "decline";
    this.sendRaw(runtime, { jsonrpc: "2.0", id: rpcId, result: { decision } });
  }

  async listModels(runtimeId: string): Promise<ProviderModel[]> {
    const runtime = this.getRuntime(runtimeId);
    let cursor: string | null = null;
    const seen = new Set<string>();
    const models: ProviderModel[] = [];
    for (;;) {
      const response = (await this.rpcCall(runtime, "model/list", {
        cursor,
        limit: 100,
        includeHidden: false,
      })) as JsonObject;
      const data = response.data;
      if (!Array.isArray(data)) {
        throw new OrbitProtocolError("invalid model/list response");
      }
      for (const item of data) {
        if (!isObject(item)) continue;
        if (item.hidden === true) continue;
        const id = typeof item.model === "string" ? item.model.trim() : "";
        if (!id) continue;
        if (models.some((model) => model.id === id)) continue;
        const efforts = Array.isArray(item.supportedReasoningEfforts)
          ? item.supportedReasoningEfforts
          : [];
        models.push({
          id,
          displayName: typeof item.displayName === "string" ? item.displayName : null,
          reasoningLevels: efforts
            .map((effort) =>
              isObject(effort) && typeof effort.reasoningEffort === "string"
                ? effort.reasoningEffort
                : null,
            )
            .filter((value): value is string => value !== null),
          contextWindow: null,
          autoCompactTokenLimit: null,
        });
      }
      const nextCursor =
        typeof response.nextCursor === "string" && response.nextCursor.length > 0
          ? response.nextCursor
          : null;
      if (!nextCursor) break;
      if (seen.has(nextCursor)) {
        throw new OrbitProtocolError("repeated model/list cursor");
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return models;
  }

  async forkAtTurn(
    runtimeId: string,
    nativeSessionId: string,
    lastTurnId: string,
    cwd: string,
    model: string | null,
  ): Promise<string> {
    const runtime = this.getRuntime(runtimeId);
    const selected = hasProviderOverride(runtime.spec)
      ? {
          provider: ORBIT_MODEL_PROVIDER,
          definition: providerConfig(runtime.spec),
        }
      : await this.defaultProviderConfig(runtime, cwd);
    const config: JsonObject = {};
    if (selected.provider !== "openai") {
      config[`model_providers.${selected.provider}`] = selected.definition;
    }
    if (runtime.modelCatalog) {
      config.model_catalog_json = runtime.modelCatalog.pathString();
    }
    const response = (await this.rpcCall(runtime, "thread/fork", {
      threadId: nativeSessionId,
      lastTurnId,
      cwd,
      model,
      modelProvider: selected.provider,
      config,
      excludeTurns: false,
    })) as JsonObject;
    const thread = isObject(response.thread) ? response.thread : null;
    if (!thread || typeof thread.id !== "string") {
      throw new OrbitProtocolError("分支响应缺少会话 ID");
    }
    const nativeId = thread.id;
    try {
      validateForkBoundary(response, lastTurnId);
    } catch (error) {
      await this.rpcCall(runtime, "thread/archive", { threadId: nativeId });
      throw error;
    }
    runtime.threadRoutes.set(
      nativeId,
      threadRouteFromDefinition(
        selected.provider,
        selected.definition,
        "thread_override",
      ),
    );
    return nativeId;
  }

  configureSessionTools(
    runtimeId: string,
    sessionKey: string,
    config: unknown,
  ): void {
    const runtime = this.getRuntime(runtimeId);
    runtime.sessionToolConfigs.set(sessionKey, config);
  }

  requestDiagnostics(sessionId: string | null): RequestRouteDiagnostic[] {
    const out: RequestRouteDiagnostic[] = [];
    for (let index = this.requestHistory.length - 1; index >= 0; index -= 1) {
      const route = this.requestHistory[index];
      if (sessionId && route.sessionId !== sessionId) continue;
      out.push({ ...route });
      if (out.length >= 20) break;
    }
    return out;
  }

  runtimeProcessId(runtimeId: string): number | null {
    return this.runtimes.get(runtimeId)?.child.pid ?? null;
  }

  private handleIncoming(
    runtime: RuntimeProcess,
    message: JsonObject,
    reasoning: Map<string, ReasoningBuffer>,
  ): void {
    if (typeof message.method !== "string") {
      if (typeof message.id === "number") {
        const pending = runtime.pending.get(message.id);
        if (pending) {
          runtime.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error !== undefined) {
            pending.reject(
              new OrbitProtocolError(redactSecrets(JSON.stringify(message.error))),
            );
          } else {
            pending.resolve(message.result ?? null);
          }
        }
      }
      return;
    }

    const method = message.method;
    const params = isObject(message.params) ? message.params : {};

    // Server-initiated approval request (has both `id` and `method`).
    if (message.id !== undefined) {
      const approvalId = uuid();
      runtime.pendingApprovals.set(approvalId, message.id);
      const sessionId =
        typeof params.threadId === "string" ? params.threadId : "";
      const taskId = typeof params.turnId === "string" ? params.turnId : "";
      const summaryCandidates = [
        typeof params.reason === "string" ? params.reason : null,
        typeof params.command === "string" ? params.command : null,
      ];
      const summary =
        summaryCandidates.find(
          (value): value is string => Boolean(value && value.trim().length > 0),
        ) ?? method;
      this.emit({
        kind: "approval_requested",
        request: {
          approvalId,
          runtimeId: runtime.spec.runtimeId,
          sessionId,
          taskId,
          kind: method,
          summary,
          detail: params,
        },
      });
      return;
    }

    const sessionId = typeof params.threadId === "string" ? params.threadId : "";
    const taskId = typeof params.turnId === "string" ? params.turnId : "";
    const itemObject = isObject(params.item) ? params.item : null;
    const itemId =
      typeof params.itemId === "string"
        ? params.itemId
        : itemObject && typeof itemObject.id === "string"
          ? itemObject.id
          : "stream";

    switch (method) {
      case "thread/name/updated": {
        const rawTitle = params.threadName;
        const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (title.length > 0) {
          this.emit({
            kind: "session_title_updated",
            sessionId,
            title,
          });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage;
        if (!isObject(usage)) return;
        const last = isObject(usage.last) ? usage.last : undefined;
        const total = isObject(usage.total) ? usage.total : undefined;
        const lastTotal = readU64(last, "totalTokens");
        const sumTotal = readU64(total, "totalTokens");
        const active = lastTotal > 0 ? last : total;
        this.emit({
          kind: "token_usage_updated",
          usage: {
            sessionId,
            taskId,
            usedTokens: lastTotal > 0 ? lastTotal : sumTotal,
            contextWindow:
              typeof usage.modelContextWindow === "number"
                ? usage.modelContextWindow
                : null,
            inputTokens: readU64(active, "inputTokens"),
            cachedInputTokens: readU64(active, "cachedInputTokens"),
            outputTokens: readU64(active, "outputTokens"),
            reasoningOutputTokens: readU64(active, "reasoningOutputTokens"),
            totalTokens: sumTotal,
          },
        });
        return;
      }
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        if (typeof params.delta === "string") {
          this.emit({
            kind: "stream_delta",
            delta: {
              sessionId,
              taskId,
              itemId,
              kind: "text",
              delta: params.delta,
            },
          });
        }
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (typeof params.delta === "string") {
          const key = `${sessionId}\u0000${taskId}\u0000${itemId}`;
          let buffer = reasoning.get(key);
          if (!buffer) {
            buffer = { summary: new Map(), content: new Map() };
            reasoning.set(key, buffer);
          }
          const parts =
            method === "item/reasoning/summaryTextDelta"
              ? buffer.summary
              : buffer.content;
          const index =
            typeof params.summaryIndex === "number"
              ? params.summaryIndex
              : typeof params.contentIndex === "number"
                ? params.contentIndex
                : 0;
          parts.set(index, `${parts.get(index) ?? ""}${params.delta}`);
          this.emit({
            kind: "stream_delta",
            delta: {
              sessionId,
              taskId,
              itemId,
              kind: "reasoning",
              delta: params.delta,
            },
          });
        }
        return;
      }
      case "item/commandExecution/outputDelta":
      case "command/exec/outputDelta":
      case "item/fileChange/outputDelta": {
        if (typeof params.delta === "string") {
          this.emit({
            kind: "stream_delta",
            delta: {
              sessionId,
              taskId,
              itemId,
              kind: "command_output",
              delta: params.delta,
            },
          });
        }
        return;
      }
      case "item/started":
      case "item/completed": {
        if (!itemObject) return;
        const msgType =
          typeof itemObject.type === "string" ? itemObject.type : "status";
        if (msgType === "userMessage") return;
        const timestamp = Date.now();
        const content = { ...itemObject } as JsonObject;
        if (msgType === "reasoning" && method === "item/completed") {
          const key = `${sessionId}\u0000${taskId}\u0000${itemId}`;
          const buffer = reasoning.get(key);
          if (buffer) {
            reasoning.delete(key);
            if (!hasReasoningText(content.summary) && buffer.summary.size > 0) {
              content.summary = [...buffer.summary.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, value]) => value);
            }
            if (!hasReasoningText(content.content) && buffer.content.size > 0) {
              content.content = [...buffer.content.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, value]) => value);
            }
          }
        }
        content.orbitStatus = method === "item/completed" ? "completed" : "running";
        if (method === "item/completed") content.orbitCompletedAt = timestamp;
        else content.orbitStartedAt = timestamp;
        this.emit({
          kind: "item_upsert",
          item: {
            id: itemId,
            sessionId,
            taskId: taskId || null,
            nativeItemId: itemId,
            seq: 0,
            role: "assistant",
            msgType,
            content,
            createdAt: timestamp,
          },
        });
        return;
      }
      case "turn/completed": {
        const turn = isObject(params.turn) ? params.turn : null;
        const resolvedTurnId =
          turn && typeof turn.id === "string" ? turn.id : taskId;
        runtime.turnThreads.delete(resolvedTurnId);
        for (const key of reasoning.keys()) {
          const [sid, turnId] = key.split("\u0000");
          if (sid === sessionId && turnId === resolvedTurnId) reasoning.delete(key);
        }
        const statusStr =
          turn && typeof turn.status === "string" ? turn.status : "completed";
        const status: TaskStatus =
          statusStr === "interrupted"
            ? "interrupted"
            : statusStr === "failed"
              ? "failed"
              : "completed";
        const turnError =
          turn && isObject(turn.error) && typeof turn.error.message === "string"
            ? redactSecrets(turn.error.message)
            : null;
        this.emit({
          kind: "task_status_changed",
          sessionId,
          taskId: resolvedTurnId,
          status,
          errorMessage: turnError,
        });
        return;
      }
      case "error": {
        const willRetry = params.willRetry === true;
        const errorObject = isObject(params.error) ? params.error : {};
        const message =
          typeof errorObject.message === "string"
            ? redactSecrets(errorObject.message)
            : "unknown codex error";
        if (willRetry) {
          console.warn(`codex [${runtime.spec.runtimeId}] transient error (retrying): ${message}`);
        } else {
          console.error(`codex [${runtime.spec.runtimeId}] error notification: ${message}`);
        }
        return;
      }
      default:
        console.debug(`ignored codex notification: ${method}`);
    }
  }
}

export const adapterInternals = {
  providerConfig,
  turnSandboxPolicy,
  isActiveWriterError,
  validateForkBoundary,
  omitNullConfigFields,
  handleIncomingForTest: (
    adapter: CodexAppServerAdapter,
    runtimeId: string,
    message: JsonObject,
    reasoning: Map<string, ReasoningBuffer>,
  ) => {
    const runtime = (adapter as unknown as { runtimes: Map<string, RuntimeProcess> })
      .runtimes.get(runtimeId);
    if (!runtime) throw new Error("runtime missing");
    (
      adapter as unknown as {
        handleIncoming(
          runtime: RuntimeProcess,
          message: JsonObject,
          reasoning: Map<string, ReasoningBuffer>,
        ): void;
      }
    ).handleIncoming(runtime, message, reasoning);
  },
};

export type { ReasoningBuffer, RuntimeProcess };
