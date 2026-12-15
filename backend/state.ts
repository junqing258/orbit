import os from "node:os";
import path from "node:path";

import type {
  ApprovalRequestPayload,
  MessageItem,
  Provider,
  ProviderFormat,
  ProviderModel,
  RuntimeInfo,
  RuntimeStatus,
  SessionStatus,
  TaskStatus,
  WebSearchProvider,
} from "./types";
import {
  type CcSwitchProviderRecord,
  type CcSwitchStatus,
  loadCcswitchCodexProviders,
} from "./providers/ccswitch";
import {
  ensureFreshCodexOAuth,
  isChatGptCodexBaseUrl,
  type CodexOAuthState,
} from "./providers/codex-oauth";
import { OrbitKernelAdapter } from "./kernel/adapter";
import type { TransportConfig } from "./kernel/types";
import { reconcileSessionOperations } from "./kernel/session-cleanup";
import { CredentialStore } from "./storage/credentials";
import { OrbitDb } from "./storage/db";
import { StaticServerManager, toServerConfig, type StaticServerConfig } from "./static/manager";
import { defaultAppSettings } from "./types";
import { now, redactSecrets } from "./util";

export interface EventSink {
  emit(event: string, payload: unknown): void;
}

export class NoopEventSink implements EventSink {
  emit(_event: string, _payload: unknown): void {
    // Tests and headless callers do not need UI events.
  }
}

export interface ActiveTaskRef {
  taskId: string;
  runtimeId: string;
  nativeTurnId: string;
}

export interface RuntimeProviderConfig {
  baseUrl: string | null;
  apiKey: string | null;
  configVersion: string;
  defaultModel: string | null;
  models: ProviderModel[];
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  requestExtra?: Record<string, unknown> | null;
  oauth?: CodexOAuthState | null;
}

export type OrbitBridgeEvent =
  | {
      type: "user_turn_started";
      sessionId: string;
      taskId: string;
      prompt: string;
      fromBot: boolean;
      internalReport: boolean;
    }
  | { type: "item_upsert"; item: MessageItem }
  | { type: "approval_requested"; request: ApprovalRequestPayload }
  | { type: "approval_resolved"; sessionId: string; approvalId: string }
  | {
      type: "task_status_changed";
      sessionId: string;
      taskId: string;
      status: TaskStatus;
      errorMessage: string | null;
    };

export interface RuntimePoolKey {
  agentType: string;
  providerId: string;
  configVersion: string;
}

function poolKeyString(key: RuntimePoolKey): string {
  return `${key.agentType}\u0000${key.providerId}\u0000${key.configVersion}`;
}

/** Tracks active and idle Agent runtimes keyed by provider snapshot. */
export class RuntimePool {
  private readonly runtimes = new Map<string, RuntimeInfo>();
  private readonly keyIndex = new Map<string, string>();

  findReusable(key: RuntimePoolKey): RuntimeInfo | null {
    const runtimeId = this.keyIndex.get(poolKeyString(key));
    if (!runtimeId) return null;
    const info = this.runtimes.get(runtimeId);
    if (!info) return null;
    return ["ready", "running", "idle"].includes(info.status) ? { ...info } : null;
  }

  register(info: RuntimeInfo): void {
    this.keyIndex.set(
      poolKeyString({
        agentType: info.agentType,
        providerId: info.providerId,
        configVersion: info.configVersion,
      }),
      info.id,
    );
    this.runtimes.set(info.id, { ...info });
  }

  updateStatus(runtimeId: string, status: RuntimeStatus): void {
    const info = this.runtimes.get(runtimeId);
    if (!info) return;
    info.status = status;
    info.lastActiveAt = now();
  }

  incrementActiveTasks(runtimeId: string): void {
    const info = this.runtimes.get(runtimeId);
    if (!info) return;
    info.activeTasks += 1;
    info.status = "running";
    info.lastActiveAt = now();
  }

  decrementActiveTasks(runtimeId: string): void {
    const info = this.runtimes.get(runtimeId);
    if (!info) return;
    info.activeTasks = Math.max(0, info.activeTasks - 1);
    if (info.activeTasks === 0 && info.status === "running") {
      info.status = "idle";
    }
    info.lastActiveAt = now();
  }

  list(): RuntimeInfo[] {
    return [...this.runtimes.values()].map((info) => ({ ...info }));
  }

  remove(runtimeId: string): RuntimeInfo | null {
    const removed = this.runtimes.get(runtimeId);
    if (!removed) return null;
    this.runtimes.delete(runtimeId);
    const key = poolKeyString({
      agentType: removed.agentType,
      providerId: removed.providerId,
      configVersion: removed.configVersion,
    });
    if (this.keyIndex.get(key) === runtimeId) this.keyIndex.delete(key);
    return { ...removed };
  }
}

/** Async broadcast channel mirroring tokio::sync::broadcast for internal events. */
export class AsyncBroadcast<T> {
  private readonly listeners = new Set<(value: T) => void>();

  subscribe(): AsyncIterable<T> & { close(): void } {
    const queue: T[] = [];
    const waiters: Array<(value: IteratorResult<T>) => void> = [];
    let closed = false;
    const listener = (value: T) => {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value, done: false });
      else queue.push(value);
    };
    this.listeners.add(listener);
    const close = () => {
      if (closed) return;
      closed = true;
      this.listeners.delete(listener);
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

  send(value: T): void {
    // No receivers: the event is dropped, matching broadcast semantics.
    for (const listener of this.listeners) listener(value);
  }

  get receiverCount(): number {
    return this.listeners.size;
  }
}

export interface AppStateOptions {
  dbPath: string;
  sink: EventSink;
  credentials?: CredentialStore;
  homeDir?: string;
}

export interface BotGatewayLike {
  shutdown(): Promise<void>;
  setStaticConfigHandler?(apply: (config: StaticServerConfig) => Promise<void>): void;
}

export class AppState {
  readonly db: OrbitDb;
  readonly events: EventSink;
  readonly homeDir: string;
  readonly credentials: CredentialStore;
  readonly runtimePool = new RuntimePool();
  readonly kernel: OrbitKernelAdapter;
  eventBridgeInstalled = false;
  ccswitchStatus: CcSwitchStatus;
  ccswitchRecords: CcSwitchProviderRecord[];
  readonly sessionRuntimeMap = new Map<string, string>();
  readonly nativeToOrbitSession = new Map<string, string>();
  readonly activeTasksBySession = new Map<string, ActiveTaskRef>();
  readonly pendingApprovalsBySession = new Map<string, ApprovalRequestPayload[]>();
  readonly orbitEvents = new AsyncBroadcast<OrbitBridgeEvent>();
  staticServer: StaticServerManager;
  watcher: { close(): void } | null = null;
  botGateway: unknown = null;
  private readonly extraShutdown: Array<() => void | Promise<void>> = [];

  private constructor(options: AppStateOptions, db: OrbitDb) {
    this.db = db;
    this.events = options.sink;
    this.homeDir = options.homeDir ?? os.homedir();
    this.credentials =
      options.credentials ?? new CredentialStore();
    const initialCc = loadCcswitchCodexProviders();
    this.ccswitchStatus = initialCc.status;
    this.ccswitchRecords = initialCc.records;
    const settings = db.loadSettings();
    this.staticServer = new StaticServerManager(
      toServerConfig(settings.staticServer),
    );
    this.kernel = new OrbitKernelAdapter(this, { homeDir: this.homeDir });
    try {
      reconcileSessionOperations(this);
    } catch {
      // Startup reconciliation is best effort.
    }
  }

  static initialize(options: AppStateOptions): AppState {
    const db = OrbitDb.open(options.dbPath);
    // A fresh process owns no previous runtime or active task references.
    db.recoverInactiveSessions(null);
    return new AppState(options, db);
  }

  static initializeWithDb(sink: EventSink, db: OrbitDb, homeDir?: string): AppState {
    return new AppState({ dbPath: "", sink, homeDir }, db);
  }

  emit(event: string, payload: unknown): void {
    this.events.emit(event, payload);
  }

  registerRuntime(info: RuntimeInfo): void {
    this.runtimePool.register(info);
  }

  unregisterRuntime(runtimeId: string): void {
    this.runtimePool.remove(runtimeId);
  }

  botWorkspacePath(): string {
    return path.join(this.db.dataDir ?? path.join(this.homeDir, ".orbit"), "bot-workspace");
  }

  registerShutdown(work: () => void | Promise<void>): void {
    this.extraShutdown.push(work);
  }

  /** Current default provider: CC Switch's selected record, then saved settings. */
  effectiveDefaultProviderId(): string | null {
    const selected = this.ccswitchRecords.find(
      (record) => record.isCurrent && record.provider.enabled,
    );
    if (selected) return selected.provider.id;
    return this.db.loadSettings().defaultProviderId ?? null;
  }

  allProviders(): Provider[] {
    const sanitize = (provider: Provider): Provider => {
      if (!provider.headers) return provider;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(provider.headers)) {
        headers[name] = /authorization|api[-_]?key|token|secret|password/iu.test(name)
          ? "***"
          : value;
      }
      return { ...provider, headers };
    };
    return [
      ...this.ccswitchRecords.map((record) => record.provider),
      ...this.db.listCustomProviders().map(sanitize),
    ];
  }

  resolveProviderWithSecret(
    providerId: string,
  ): { provider: Provider; apiKey: string | null; oauth?: CodexOAuthState | null } | null {
    const record = this.ccswitchRecords.find(
      (item) => item.provider.id === providerId,
    );
    if (record) {
      return {
        provider: record.provider,
        apiKey: record.apiKey,
        oauth: record.oauth ?? null,
      };
    }
    const custom = this.db
      .listCustomProviders()
      .find((provider) => provider.id === providerId);
    if (!custom) return null;
    let secret: string | null = null;
    if (custom.credentialRef) {
      secret = this.credentials.getSecret(custom.credentialRef);
    }
    return { provider: custom, apiKey: secret, oauth: null };
  }

  /**
   * Effective search API key: explicitly saved web-search secret first; for
   * DeepSeek, fall back to a configured api.deepseek.com provider key unless
   * the search endpoint points at a different host.
   */
  resolveWebSearchKey(
    provider: WebSearchProvider,
    endpoint?: string | null,
  ): { apiKey: string | null; source: "stored" | "provider" | null } {
    const stored = this.credentials
      .getSecret(CredentialStore.makeWebSearchRef(provider))
      ?.trim();
    if (stored) return { apiKey: stored, source: "stored" };
    if (provider !== "deepseek") return { apiKey: null, source: null };
    if (endpoint && endpoint.trim()) {
      try {
        if (new URL(endpoint.trim()).hostname.toLowerCase() !== "api.deepseek.com") {
          return { apiKey: null, source: null };
        }
      } catch {
        return { apiKey: null, source: null };
      }
    }
    for (const candidate of this.allProviders()) {
      if (!candidate.enabled) continue;
      try {
        if (new URL(candidate.baseUrl ?? "").hostname.toLowerCase() !== "api.deepseek.com") {
          continue;
        }
      } catch {
        continue;
      }
      const resolved = this.resolveProviderWithSecret(candidate.id);
      const key = resolved?.apiKey?.trim();
      if (key) return { apiKey: key, source: "provider" };
    }
    return { apiKey: null, source: null };
  }

  kernelTransportConfig(): TransportConfig | undefined {
    const kernel = this.db.loadSettings().kernel ?? {};
    const merged: TransportConfig = {};
    if (kernel.proxyUrl) merged.proxy = kernel.proxyUrl;
    if (kernel.noProxy) merged.noProxy = kernel.noProxy;
    if (kernel.caCert) merged.caCert = kernel.caCert;
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  syncProviderOAuth(
    providerId: string,
    apiKey: string,
    headers?: Record<string, string>,
  ): void {
    const record = this.ccswitchRecords.find(
      (item) => item.provider.id === providerId,
    );
    if (!record) return;
    record.apiKey = apiKey;
    record.provider.hasCredential = Boolean(apiKey.trim().length > 0);
    if (headers && Object.keys(headers).length > 0) {
      record.provider.headers = { ...(record.provider.headers ?? {}), ...headers };
    }
  }

  async resolveFreshProviderAuth(
    providerId: string,
    oauth: CodexOAuthState | null | undefined,
    options?: { forceRefresh?: boolean; transport?: TransportConfig },
  ): Promise<{ apiKey: string; headers: Record<string, string> } | null> {
    if (!oauth) return null;
    const fresh = await ensureFreshCodexOAuth(oauth, {
      forceRefresh: options?.forceRefresh,
      transport: options?.transport ?? this.kernelTransportConfig(),
    });
    if (fresh) {
      this.syncProviderOAuth(providerId, fresh.apiKey, fresh.headers);
    }
    return fresh;
  }

  resolveRuntimeProvider(providerId: string): RuntimeProviderConfig {
    if (providerId === "default") {
      throw new Error(
        "provider error: 未找到所选供应商: default，请重新选择供应商",
      );
    }
    const resolved = this.resolveProviderWithSecret(providerId);
    if (!resolved) {
      throw new Error(
        `provider error: 未找到所选供应商: ${providerId}，请重新选择供应商`,
      );
    }
    const { provider, apiKey, oauth } = resolved;
    if (!provider.enabled) {
      throw new Error("provider error: 所选供应商不可用");
    }
    let parsed: URL;
    try {
      parsed = new URL(provider.baseUrl.trim());
    } catch {
      throw new Error("provider error: 所选供应商的 Base URL 无效，请检查供应商设置");
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      !parsed.hostname
    ) {
      throw new Error("provider error: 所选供应商的 Base URL 必须是 HTTP(S) 地址");
    }
    const hasApiKey = Boolean(apiKey && apiKey.trim().length > 0);
    const hasRefreshableOAuth = Boolean(oauth?.refreshToken);
    if (provider.hasCredential && !hasApiKey && !hasRefreshableOAuth) {
      throw new Error("provider error: 无法读取所选供应商的 API Key，请检查供应商设置");
    }
    if (
      isChatGptCodexBaseUrl(provider.baseUrl) &&
      !hasApiKey &&
      !hasRefreshableOAuth
    ) {
      throw new Error(
        "provider error: 未找到 OpenAI ChatGPT 登录凭据，请先在 Codex CLI 或 CC Switch 中登录 OpenAI 账号",
      );
    }
    const apiFormat: ProviderFormat = provider.apiFormat ?? "openai-responses";
    const authMode =
      provider.authMode ?? (apiFormat === "anthropic" ? "x-api-key" : "bearer");
    return {
      baseUrl: provider.baseUrl.trim(),
      apiKey,
      configVersion: provider.configVersion,
      defaultModel: provider.defaultModel,
      models: provider.models,
      apiFormat,
      authMode,
      headers: provider.headers ?? {},
      requestExtra: provider.requestExtra ?? null,
      oauth: oauth ?? null,
    };
  }

  async shutdownBackgroundServices(): Promise<void> {
    for (const runtime of this.runtimePool.list()) {
      try {
        await this.kernel.stop(runtime.id);
      } catch (error) {
        console.warn(
          `failed to stop runtime during shutdown: ${redactSecrets(String(error))}`,
        );
      }
    }
    try {
      await this.kernel.stopAll();
    } catch {
      // Best effort.
    }
    const gateway = this.botGateway as
      | { shutdown?: () => Promise<void> }
      | null;
    if (gateway?.shutdown) await gateway.shutdown();
    await this.staticServer.shutdown();
    this.watcher?.close();
    for (const work of this.extraShutdown.splice(0)) {
      await work();
    }
  }

  defaultReasoningEffort(): string {
    return (
      this.db.loadSettings().defaultReasoningEffort ??
      defaultAppSettings().defaultReasoningEffort
    );
  }
}

export function sessionStatusForTask(
  status: TaskStatus,
): SessionStatus {
  switch (status) {
    case "running":
      return "running";
    case "failed":
      return "error";
    case "completed":
    case "interrupted":
      return "idle";
  }
}

export function orbitDataDir(dbPath: string): string {
  return path.dirname(dbPath);
}
