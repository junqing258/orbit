/**
 * Session loop for the built-in Orbit kernel: provider-native transcript,
 * layered retries, compaction, poison recovery, tool execution and event mapping.
 */
import crypto from "node:crypto";

import { redactSecrets } from "../util";

import type { AgentEvent } from "./interface";
import { CancelledError, TranscriptConflictError } from "./errors";
import {
  buildContextBlock,
  buildSystemPrompt,
  buildUserParts,
  PROGRESS_REMINDER,
} from "./context";
import {
  COMPACTION_PREFIX,
  COMPACTION_SUFFIX,
  COMPACTION_SYSTEM,
  compactionSettings,
  compactionThreshold,
  contextTokens,
  estimateTokens,
  isOverflow,
  prepareCompaction,
  summaryPrompt,
  usageCheckpoint,
  type CompactionHost,
} from "./compaction";
import { computeCost, pricingFor } from "./pricing";
import {
  connectionFailure,
  connectionProblem,
  errorDetail,
  failureText,
  imageInputError,
  isNetworkFailure,
  isOverflowError,
  isUnpairedError,
  ModelError,
  NON_RETRYABLE_CODES,
  refusedHere,
  retryDelayMs,
  toModelError,
  USAGE_LIMIT_CODE,
} from "./retry";
import {
  HttpStatusError,
  StreamFailure,
  StreamInterrupted,
  StreamStalled,
} from "./providers/base";
import { convert, FORMAT_NAMES } from "./providers/convert";
import {
  NO_RESULT,
  TranscriptStore,
  type ForkSource,
} from "./transcript";
import { Trace } from "./trace";
import { summarizeWebSearchOutput } from "./tools/web-search";
import type {
  KernelConfig,
  ModelProvider,
  NormalizedResponse,
  ProviderHost,
  SessionConfigSnapshot,
  SessionMeta,
  TranscriptItem,
} from "./types";
import type { TurnRuntime } from "./adapter-types";

export interface TurnResult {
  status: "completed" | "interrupted" | "failed";
  errorMessage: string | null;
  summary: string;
}

interface AttemptState {
  id: string;
  attempt: number;
  reasoningId: string;
  textId: string;
  reasoning: string;
  text: string;
  reasoningStarted: boolean;
  textStarted: boolean;
  startedAt: number;
  finalized: boolean;
}

class Reminder {
  private since = Date.now();
  private silent = 0;
  sent = 0;
  observe(text: string): void {
    if (text.trim()) {
      this.since = Date.now();
      this.silent = 0;
      this.sent = 0;
    } else {
      this.silent += 1;
    }
  }
  note(): string | null {
    if (!this.silent || this.sent >= 3) return null;
    if (this.silent < 5 && Date.now() - this.since < 60_000) return null;
    this.sent += 1;
    this.silent = 0;
    this.since = Date.now();
    return PROGRESS_REMINDER;
  }
}

function sleepWithCancel(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const NEVER_ABORTED_SIGNAL = new AbortController().signal;

function truncateUi(text: string, limit = 20_000): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[${text.length - limit} chars truncated in UI view]…`;
}

export class AgentLoop {
  readonly store: TranscriptStore;
  readonly trace: Trace;
  items: TranscriptItem[] = [];
  meta: SessionMeta;
  config: SessionConfigSnapshot;
  private loaded = false;
  private notes: string[] = [];
  private provider: ModelProvider | null = null;
  private cfg: KernelConfig | null = null;
  private requestEnds: number[] = [];
  private controller: AbortController | null = null;
  private activeRuntime: TurnRuntime | null = null;
  private attemptSeq = 0;
  private attempt: AttemptState | null = null;
  private currentRequest: number | null = null;
  private retryWaitedMs = 0;
  private busy = false;
  private idleWaiters: Array<() => void> = [];

  constructor(
    options: {
      sessionId: string;
      sessionDir: string;
      traceDir: string;
      emit: (event: AgentEvent) => void;
    },
  ) {
    this.sessionId = options.sessionId;
    this.emit = options.emit;
    this.store = new TranscriptStore(options.sessionDir, options.sessionId);
    this.trace = new Trace(options.traceDir);
    this.meta = this.store.readMeta();
    this.config = this.store.readConfig() ?? this.storeDefaultConfig();
  }

  readonly sessionId: string;
  private readonly emit: (event: AgentEvent) => void;

  private storeDefaultConfig(): SessionConfigSnapshot {
    this.store.ensureDirs();
    const loaded = this.store.load();
    this.meta = loaded.meta;
    this.config = loaded.config;
    return loaded.config;
  }

  private emitStatus(title: string, text: string): void {
    const runtime = this.activeRuntime;
    const now = Date.now();
    const id = `status:${this.sessionId}:${now}:${Math.random().toString(16).slice(2, 8)}`;
    this.emit({
      kind: "item_upsert",
      item: {
        id,
        sessionId: this.sessionId,
        taskId: runtime?.taskId ?? null,
        nativeItemId: id,
        seq: 0,
        role: "assistant",
        msgType: "status",
        content: { title, text, orbitStatus: "completed", orbitCompletedAt: now },
        createdAt: now,
      },
    });
  }

  setSessionSnapshot(snapshot: Partial<SessionConfigSnapshot>): void {
    this.config = { ...this.config, ...snapshot, updatedAt: Date.now() };
    this.store.saveConfig(this.config);
  }

  /** Load the transcript and repair unpaired tool calls (crash/interrupt recovery). */
  open(
    provider?: ModelProvider,
    cfg?: KernelConfig,
  ): { resumed: boolean; items: TranscriptItem[] } {
    this.store.ensureDirs();
    const existed = this.store.exists();
    const loaded = this.store.load();
    this.items = loaded.items;
    this.meta = loaded.meta;
    this.config = loaded.config;
    this.loaded = true;
    if (provider) this.provider = provider;
    if (cfg) this.cfg = cfg;
    if (!this.cfg && provider) {
      this.cfg = {
        model: this.config.model ?? "unknown",
        api_base: "",
        provider: provider.name,
      };
    }
    let resumed = existed;
    if (existed && this.provider) {
      const added = this.repairToolPairs();
      if (added > 0) resumed = true;
    }
    return { resumed, items: this.items };
  }

  isBusy(): boolean {
    return this.busy;
  }

  currentSignal(): AbortSignal {
    return this.controller?.signal ?? NEVER_ABORTED_SIGNAL;
  }

  waitIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  cancel(): void {
    const controller = this.controller;
    if (controller && !controller.signal.aborted) controller.abort();
  }

  respondApproval(approvalId: string, decision: "accept" | "accept_for_session" | "decline"): boolean {
    return this.activeRuntime?.approvalGate
      ? this.activeRuntime.approvalGate.respond(approvalId, decision)
      : false;
  }

  /** Current transcript in the format of the active provider. */
  snapshotItems(): TranscriptItem[] {
    return [...this.items];
  }

  private appendNote(text: string): void {
    this.notes.push(text);
  }

  private flushNotes(): void {
    if (this.notes.length === 0 || !this.provider || !this.cfg) return;
    const host = this.buildHost({
      items: this.items,
      prompt: "",
      tools: [],
    });
    this.provider.addNote(host, this.notes.join("\n"));
    this.notes = [];
  }

  repairToolPairs(): number {
    if (!this.provider) return 0;
    const added = this.provider.pairCalls(this.items, NO_RESULT);
    if (added > 0) {
      this.appendNote(
        `[harness] ${added} tool call(s) had no result because the agent process stopped before they returned; each got an error result. Re-run them if still needed.`,
      );
      this.flushNotes();
      this.store.journal("tool_result_repair", { added });
      this.store.save(this.items, this.meta, { good: true, force: true });
      this.emitStatus(
        "已修复中断的工具调用",
        `${added} 个未返回结果的工具调用已补上中断结果，会话可继续。`,
      );
      return added;
    }
    return 0;
  }

  private ensureFormat(runtime: TurnRuntime): void {
    const previousFormat = this.config.providerFormat;
    const nextFormat = runtime.cfg.provider;
    if (previousFormat === nextFormat) {
      this.provider = runtime.provider;
      this.cfg = runtime.cfg;
      return;
    }
    this.provider = runtime.provider;
    this.cfg = runtime.cfg;
    if (this.items.length > 0) {
      const converted = convert(this.items, previousFormat, nextFormat);
      if (!converted) {
        throw new Error(
          `会话无法从 ${FORMAT_NAMES[previousFormat]} 切换到 ${FORMAT_NAMES[nextFormat]}`,
        );
      }
      // Archive the old generation in its native format for forks at old turns.
      this.store.archiveGeneration(
        this.meta,
        this.items,
        `api_switch:${previousFormat}->${nextFormat}`,
        previousFormat,
      );
      const before = this.items.length;
      this.trace.edit(this.meta.turn, "api_switch", this.items, converted);
      this.items = converted;
      this.requestEnds = [];
      this.appendNote(
        `[harness] the person switched the model from ${this.config.model ?? previousFormat} to ${runtime.cfg.model}. ` +
          `transcript.json was converted to the ${FORMAT_NAMES[nextFormat]} API format; earlier reasoning could not be carried over.`,
      );
      this.flushNotes();
      this.store.journal("api_switch", {
        model: runtime.cfg.model,
        before: previousFormat,
        after: nextFormat,
        items_before: before,
        items_after: this.items.length,
      });
      this.emitStatus(
        "已切换模型协议",
        `上下文已转换为 ${FORMAT_NAMES[nextFormat]} 格式；此前的推理记录未保留。`,
      );
    }
    this.config = {
      ...this.config,
      providerFormat: nextFormat,
      model: runtime.cfg.model,
      updatedAt: Date.now(),
    };
    this.store.saveConfig(this.config);
    this.store.save(this.items, this.meta, { good: true });
  }

  private compactionHost(host: ProviderHost): CompactionHost {
    return {
      cfg: host.cfg,
      items: host.items,
      prompt: host.prompt,
      tools: host.tools as unknown[],
      provider: this.provider!,
      meta: this.meta,
    };
  }

  private buildHost(overrides: {
    cfg?: KernelConfig;
    items?: TranscriptItem[];
    prompt: string;
    tools: unknown[];
    signal?: AbortSignal;
    onStream?: (kind: string, data: Record<string, unknown>) => void;
    silentStream?: boolean;
  }): ProviderHost {
    const agent = this;
    const cfg = overrides.cfg ?? this.cfg!;
    return {
      cfg,
      items: overrides.items ?? this.items,
      prompt: overrides.prompt,
      tools: overrides.tools as never,
      meta: { session_id: this.meta.session_id || this.sessionId },
      request_ends: this.requestEnds,
      signal: overrides.signal ?? this.controller?.signal,
      _check_cancel() {
        if ((overrides.signal ?? agent.controller?.signal)?.aborted) {
          throw new CancelledError();
        }
      },
      _on_stream(kind, data) {
        if (overrides.silentStream) return;
        overrides.onStream?.(kind, data);
      },
      sending(body, key, cachePoints) {
        agent.currentRequest = agent.trace.request(
          body as Record<string, unknown>,
          key,
          agent.meta.turn,
          cachePoints,
        );
      },
    };
  }

  private beginAttempt(): AttemptState {
    const runtime = this.activeRuntime!;
    this.attemptSeq += 1;
    const id = `${runtime.taskId}:m${this.meta.model_calls + 1}:a${this.attemptSeq}`;
    const state: AttemptState = {
      id,
      attempt: this.attemptSeq,
      reasoningId: `${id}:reasoning`,
      textId: `${id}:text`,
      reasoning: "",
      text: "",
      reasoningStarted: false,
      textStarted: false,
      startedAt: Date.now(),
      finalized: false,
    };
    this.attempt = state;
    return state;
  }

  private onStreamEvent(kind: string, data: Record<string, unknown>): void {
    const runtime = this.activeRuntime;
    const attempt = this.attempt;
    if (!runtime || !attempt || attempt.finalized) return;
    const delta = typeof data.delta === "string" ? data.delta : "";
    if (kind === "response.reasoning_summary_text.delta" && delta) {
      attempt.reasoning += delta;
      if (!attempt.reasoningStarted) attempt.reasoningStarted = true;
      runtime.emit({
        kind: "stream_delta",
        delta: {
          sessionId: this.sessionId,
          taskId: runtime.taskId,
          itemId: attempt.reasoningId,
          kind: "reasoning",
          delta,
        },
      });
    } else if (kind === "response.output_text.delta" && delta) {
      attempt.text += delta;
      if (!attempt.textStarted) attempt.textStarted = true;
      runtime.emit({
        kind: "stream_delta",
        delta: {
          sessionId: this.sessionId,
          taskId: runtime.taskId,
          itemId: attempt.textId,
          kind: "text",
          delta,
        },
      });
    }
  }

  private upsertAssistantItem(
    nativeItemId: string,
    msgType: string,
    content: Record<string, unknown>,
    createdAt: number,
  ): void {
    const runtime = this.activeRuntime;
    if (!runtime) return;
    runtime.emit({
      kind: "item_upsert",
      item: {
        id: nativeItemId,
        sessionId: this.sessionId,
        taskId: runtime.taskId,
        nativeItemId,
        seq: 0,
        role: "assistant",
        msgType,
        content,
        createdAt,
      },
    });
  }

  private finalizeAttempt(options: {
    success: boolean;
    final?: boolean;
    replyText?: string;
    error?: unknown;
  }): void {
    const attempt = this.attempt;
    if (!attempt || attempt.finalized) return;
    attempt.finalized = true;
    const now = Date.now();
    const failed = !options.success;
    const reasoning = attempt.reasoning.trim();
    if (reasoning) {
      this.upsertAssistantItem(
        attempt.reasoningId,
        "reasoning",
        {
          text: attempt.reasoning,
          summary: attempt.reasoning,
          orbitStatus: "completed",
          orbitStartedAt: attempt.startedAt,
          orbitCompletedAt: now,
          status: failed ? "failed" : "completed",
          ...(failed ? { orbitFailedAttempt: true } : {}),
        },
        attempt.startedAt,
      );
    }
    const text = (options.replyText ?? attempt.text).trim()
      ? (options.replyText ?? attempt.text)
      : attempt.text;
    if (text) {
      this.upsertAssistantItem(
        attempt.textId,
        "agentMessage",
        {
          text,
          orbitStatus: "completed",
          orbitStartedAt: attempt.startedAt,
          orbitCompletedAt: now,
          phase: options.final ? "final_answer" : "process",
          status: failed ? "failed" : "completed",
          ...(failed ? { orbitFailedAttempt: true } : {}),
        },
        attempt.startedAt,
      );
    }
  }

  private account(
    resp: NormalizedResponse,
    options: { emitUsage: boolean; purpose?: string },
  ): void {
    const cfg = this.cfg!;
    const u = resp.usage ?? {};
    const inp = Number(u.input_tokens ?? 0);
    const cached = Number(u.input_tokens_details?.cached_tokens ?? 0);
    const written = Number(u.input_tokens_details?.cache_write_tokens ?? 0);
    const out = Number(u.output_tokens ?? 0);
    const reasoning = Number(u.output_tokens_details?.reasoning_tokens ?? 0);
    const pricing = pricingFor(cfg.model, cfg.pricing_per_token);
    let cost = 0;
    let hasCost = false;
    if (pricing) {
      cost = computeCost(pricing, inp, cached, written, out);
      hasCost = true;
    } else if (typeof u.cost_usd === "number") {
      cost = u.cost_usd;
      hasCost = true;
    } else {
      this.meta.cost_known = false;
    }
    this.meta.model_calls += 1;
    this.meta.input_tokens += inp;
    this.meta.cached_tokens += cached;
    this.meta.cache_write_tokens += written;
    this.meta.output_tokens += out;
    this.meta.reasoning_tokens += reasoning;
    this.meta.cost_usd = Math.round((this.meta.cost_usd + cost) * 1e6) / 1e6;
    const lastContext = this.meta.last_context_tokens;
    const compactionUsage = this.meta.compaction_usage;
    this.meta.last_context_tokens = inp;
    this.store.journal("model_call", {
      request: this.currentRequest,
      model: resp.model ?? null,
      request_model: cfg.model,
      ...(options.purpose ? { purpose: options.purpose } : {}),
      status: resp.status,
      input_tokens: inp,
      cached_tokens: cached,
      cache_write_tokens: written,
      output_tokens: out,
      reasoning_tokens: reasoning,
      cost_usd: hasCost ? Math.round(cost * 1e6) / 1e6 : null,
      latency_s: resp._latency_s ?? null,
      incomplete: resp.incomplete_details ?? null,
    });
    if (options.purpose === "compaction") {
      this.meta.last_context_tokens = lastContext;
      this.meta.compaction_usage = compactionUsage ?? null;
    }
    if (options.emitUsage && this.activeRuntime) {
      const contextWindow =
        typeof cfg.context_window === "number" && cfg.context_window > 0
          ? cfg.context_window
          : null;
      this.activeRuntime.emit({
        kind: "token_usage_updated",
        usage: {
          sessionId: this.sessionId,
          taskId: this.activeRuntime.taskId,
          usedTokens: inp + out,
          contextWindow,
          inputTokens: inp,
          cachedInputTokens: cached,
          outputTokens: out,
          reasoningOutputTokens: reasoning,
          totalTokens: this.meta.input_tokens + this.meta.output_tokens,
        },
      });
    }
  }

  private authToken(cfg: KernelConfig): string | null {
    return cfg.apiKey ?? null;
  }

  private retryLimit(cfg: KernelConfig, key: "request_max_retries" | "stream_max_retries"): number {
    const raw = cfg[key];
    const defaults: Record<string, number> = {
      request_max_retries: 4,
      stream_max_retries: 5,
    };
    const value = typeof raw === "number" ? raw : defaults[key];
    return Math.min(100, Math.max(0, Math.floor(value)));
  }

  private async backoff(
    waitMs: number,
    reason: string,
    attempt: number,
    layer: string,
    status: number | null = null,
    detail = "",
  ): Promise<void> {
    const cfg = this.cfg!;
    const budget = typeof cfg.retry_budget_s === "number" ? cfg.retry_budget_s : null;
    if (budget !== null && this.retryWaitedMs / 1000 + waitMs / 1000 > budget) {
      throw new ModelError(status ?? 0, detail || reason);
    }
    this.store.journal("model_retry", {
      reason,
      status,
      wait_s: Math.round(waitMs) / 1000,
      attempt: attempt + 1,
      layer,
      detail: detail.slice(0, 2000),
    });
    await sleepWithCancel(waitMs, this.controller!.signal);
    this.retryWaitedMs += waitMs;
  }

  private gaveUp(error: ModelError): ModelError {
    error.retriedS = this.retryWaitedMs / 1000;
    this.store.journal("model_failed", {
      status: error.status,
      code: error.code,
      body: error.body.slice(0, 2000),
      retried_s: error.retriedS,
    });
    return error;
  }

  private async sendOnce(
    host: ProviderHost,
    token: string | null,
  ): Promise<NormalizedResponse> {
    const started = Date.now();
    this.currentRequest = null;
    try {
      const out = await this.provider!.send(host, token, "api_key");
      out._latency_s = (Date.now() - started) / 1000;
      this.trace.response(this.currentRequest ?? -1, true, {
        latency_s: Math.round(out._latency_s * 1000) / 1000,
        status: out.status,
        output: out.output,
        usage: out.usage ?? {},
        ...(out.incomplete_details ? { incomplete_details: out.incomplete_details } : {}),
        ...(out.refusal ? { refusal: out.refusal } : {}),
        ...(out.stop_reason ? { stop_reason: out.stop_reason } : {}),
      });
      return out;
    } catch (error) {
      this.trace.response(this.currentRequest ?? -1, false, {
        latency_s: Math.round((Date.now() - started)) / 1000,
        error_type: error instanceof Error ? error.name : typeof error,
        status: (error as { status?: number }).status ?? null,
        code: (error as { code?: string }).code ?? null,
        error: redactSecrets(
          String(
            (error as { body?: string }).body ??
              (error instanceof Error ? error.message : error),
          ),
        ),
      });
      throw error;
    }
  }

  /** Request-layer retries (HTTP 5xx, OAuth 401 refresh, and connection failures). */
  private async sendRequest(host: ProviderHost, token: string | null): Promise<NormalizedResponse> {
    const cfg = this.cfg!;
    const limit = this.retryLimit(cfg, "request_max_retries");
    const signal = this.controller!.signal;
    let currentToken = token;
    let authRefreshed = false;
    if (cfg.resolveAuth) {
      const fresh = await cfg.resolveAuth(false);
      if (fresh) {
        currentToken = fresh.apiKey;
        cfg.apiKey = fresh.apiKey;
        host.cfg.apiKey = fresh.apiKey;
        if (fresh.headers && Object.keys(fresh.headers).length > 0) {
          cfg.headers = { ...(cfg.headers ?? {}), ...fresh.headers };
          host.cfg.headers = { ...(host.cfg.headers ?? {}), ...fresh.headers };
        }
      }
    }
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= limit; attempt += 1) {
      if (signal.aborted) throw new CancelledError();
      try {
        return await this.sendOnce(host, currentToken);
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        lastError = error;
        if (error instanceof HttpStatusError) {
          if (error.status === 401 && !authRefreshed && cfg.resolveAuth) {
            authRefreshed = true;
            const fresh = await cfg.resolveAuth(true);
            if (fresh) {
              currentToken = fresh.apiKey;
              cfg.apiKey = fresh.apiKey;
              host.cfg.apiKey = fresh.apiKey;
              if (fresh.headers && Object.keys(fresh.headers).length > 0) {
                cfg.headers = { ...(cfg.headers ?? {}), ...fresh.headers };
                host.cfg.headers = { ...(host.cfg.headers ?? {}), ...fresh.headers };
              }
              attempt -= 1;
              continue;
            }
          }
          const modelError = new ModelError(error.status, error.body);
          if (
            error.status < 500 ||
            (modelError.code !== null && NON_RETRYABLE_CODES.has(modelError.code)) ||
            isOverflowError(modelError) ||
            attempt === limit
          ) {
            if (attempt === limit && error.status >= 500) throw this.gaveUp(modelError);
            throw error;
          }
          const wait = error.retryAfter !== null ? error.retryAfter * 1000 : retryDelayMs(attempt);
          await this.backoff(wait, `HTTP ${error.status}`, attempt, "request", error.status, errorDetail(error.body));
          continue;
        }
        if (error instanceof StreamFailure || error instanceof StreamInterrupted || error instanceof StreamStalled) {
          throw error;
        }
        if (isNetworkFailure(error)) {
          if (refusedHere(error, cfg.api_base)) {
            if (attempt >= 2) throw this.gaveUp(toModelError(error));
          }
          if (attempt === limit) {
            if (error instanceof Error && error.name === "TransportError" && (error as never as { kind?: string }).kind === "tls") {
              throw this.gaveUp(toModelError(error));
            }
            throw error;
          }
          if (error instanceof Error && (error as never as { kind?: string }).kind === "tls") {
            throw this.gaveUp(toModelError(error));
          }
          await this.backoff(retryDelayMs(attempt), connectionProblem(error), attempt, "request");
          continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new ModelError(0, "request retry loop exhausted");
  }

  /** Stream-layer retries with attempt isolation hooks. */
  private async callModel(
    host: ProviderHost,
    hooks: {
      begin: () => void;
      fail: () => void;
    },
  ): Promise<NormalizedResponse> {
    const cfg = this.cfg!;
    const signal = this.controller!.signal;
    const limit = this.retryLimit(cfg, "stream_max_retries");
    const token = this.authToken(cfg);
    this.retryWaitedMs = 0;
    let retries = 0;
    let connectionRetries = 0;
    let lastError: ModelError | null = null;
    while (true) {
      if (signal.aborted) throw new CancelledError();
      hooks.begin();
      try {
        const resp = await this.sendRequest(host, token);
        return resp;
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        hooks.fail();
        let retryAfterMs: number | null = null;
        let status: number | null = null;
        let reason = "";
        let detail = "";
        if (error instanceof HttpStatusError) {
          const modelError = new ModelError(error.status, error.body);
          lastError = modelError;
          if (modelError.code !== null && NON_RETRYABLE_CODES.has(modelError.code)) {
            throw this.gaveUp(modelError);
          }
          const rateLimit =
            modelError.code === "rate_limit_exceeded" || modelError.code === "rate_limit_error";
          if (
            !(
              error.status === 408 ||
              error.status === 409 ||
              (error.status === 429 && rateLimit) ||
              ((error.status === 429 || error.status >= 500) && error.retryAfter !== null)
            )
          ) {
            throw this.gaveUp(modelError);
          }
          retryAfterMs = error.retryAfter !== null ? error.retryAfter * 1000 : null;
          status = error.status;
          reason = `HTTP ${status}`;
          detail = errorDetail(error.body);
        } else if (error instanceof StreamFailure) {
          const modelError = new ModelError(
            error.code === USAGE_LIMIT_CODE ? 429 : 200,
            error.body,
          );
          lastError = modelError;
          if (
            (error.code !== null && NON_RETRYABLE_CODES.has(error.code)) ||
            imageInputError(error.body) ||
            isOverflowError(modelError)
          ) {
            throw modelError;
          }
          retryAfterMs = error.retryAfter !== null ? error.retryAfter * 1000 : null;
          if (
            ["server_overloaded", "policy_capacity_unavailable"].includes(error.code ?? "") &&
            retryAfterMs === null
          ) {
            throw modelError;
          }
          status = modelError.status;
          reason = `the stream failed (${error.code ?? "error"})`;
          detail = errorDetail(error.body);
        } else if (error instanceof StreamInterrupted || error instanceof StreamStalled) {
          reason = connectionProblem(error);
          detail = error.message;
          lastError = new ModelError(0, reason);
        } else if (isNetworkFailure(error)) {
          reason = connectionProblem(error);
          detail = reason;
          if (refusedHere(error, cfg.api_base)) throw this.gaveUp(toModelError(error));
          lastError = toModelError(error);
          if (connectionFailure(error) && cfg.unbounded_connection_retries === true) {
            const wait = Math.min(5_000 * 2 ** Math.min(connectionRetries, 4), 60_000);
            await this.backoff(wait, reason, connectionRetries, "connection");
            connectionRetries += 1;
            continue;
          }
        } else {
          throw error;
        }
        if (retries >= limit) {
          throw this.gaveUp(lastError ?? new ModelError(0, reason));
        }
        const wait = retryAfterMs ?? retryDelayMs(retries);
        try {
          await this.backoff(wait, reason, retries, "stream", status, detail);
        } catch (modelError) {
          throw this.gaveUp(modelError instanceof ModelError ? modelError : new ModelError(status ?? 0, detail));
        }
        retries += 1;
      }
    }
  }

  private handleRefusal(resp: NormalizedResponse): string | null {
    const details = resp.refusal;
    let detected = details ?? null;
    if (!detected && Array.isArray(resp.output)) {
      for (const item of resp.output as TranscriptItem[]) {
        if (item.type === "message" && Array.isArray(item.content)) {
          if (
            item.content.some(
              (part) =>
                part &&
                typeof part === "object" &&
                (part as TranscriptItem).type === "refusal",
            )
          ) {
            detected = { type: "refusal" };
            break;
          }
        }
      }
    }
    if (!detected) return null;
    const category =
      typeof detected === "object" && typeof (detected as TranscriptItem).category === "string"
        ? String((detected as TranscriptItem).category)
        : null;
    this.store.journal("refusal", {
      details: detected,
      discarded_blocks: Array.isArray(resp.output) ? resp.output.length : 0,
    });
    this.trace.note(this.currentRequest, "refusal", {
      category,
      discarded_blocks: Array.isArray(resp.output) ? resp.output.length : 0,
    });
    return (
      "the model's safety classifier declined this turn" +
      (category ? ` (${category})` : "") +
      "; nothing from that response was kept or run"
    );
  }

  /** Summarize older history into a checkpoint. Returns false when compaction is not applicable. */
  private async compactContext(
    force: boolean,
    makeHost: () => ProviderHost,
  ): Promise<boolean> {
    const cfg = this.cfg!;
    const provider = this.provider!;
    const opts = compactionSettings(cfg);
    const host = makeHost();
    const before = contextTokens(this.compactionHost(host));
    const limit = compactionThreshold(cfg, opts.enabled ? opts : { ...opts, threshold_tokens: null });
    if (!force && (limit === null || before <= limit)) return false;
    const prepared = prepareCompaction(this.items, opts.keep_recent_tokens);
    if (!prepared) return false;
    if (this.controller!.signal.aborted) throw new CancelledError();
    const originalItems = this.items;
    const originalSha = this.meta.transcript_sha;
    const reason = force ? "overflow" : opts.enabled ? "threshold" : "fallback";
    const lastContext = this.meta.last_context_tokens;
    const compactionUsage = this.meta.compaction_usage ?? null;
    this.store.journal("compaction_start", { tokens_before: before, reason });
    let summary = "";
    try {
      const tasks: Array<{ items: TranscriptItem[]; previous: string; split: boolean }> = [
        { items: prepared.history, previous: prepared.previous, split: false },
      ];
      if (prepared.prefix.length > 0) {
        tasks.push({ items: prepared.prefix, previous: "", split: true });
      }
      const parts: string[] = [];
      for (const task of tasks) {
        if (task.items.length === 0 && !task.previous) continue;
        const content = summaryPrompt(task.items, provider.name, task.previous, task.split);
        let cap = Number(cfg.max_output_tokens || 16384);
        if (typeof cfg.context_window === "number" && cfg.context_window > 0) {
          cap = Math.min(
            cap,
            cfg.context_window -
              estimateTokens(provider.user([{ type: "input_text", text: content }])) -
              estimateTokens(COMPACTION_SYSTEM) -
              1024,
          );
        }
        if (cap < 256) throw new Error("not enough context space to generate a summary");
        const extra = { ...((cfg.request_extra as Record<string, unknown>) ?? {}) };
        for (const key of [
          "tools",
          "tool_choice",
          "parallel_tool_calls",
          "messages",
          "input",
          "system",
          "instructions",
          "max_tokens",
          "max_completion_tokens",
          "max_output_tokens",
          "response_format",
          "text",
        ]) {
          delete extra[key];
        }
        const summaryCfg: KernelConfig = {
          ...cfg,
          max_output_tokens: cap,
          mid_turn_steering: "off",
          parallel_tool_calls: true,
          request_extra: extra,
        };
        const summaryHost = this.buildHost({
          cfg: summaryCfg,
          items: [provider.user([{ type: "input_text", text: content }])],
          prompt: COMPACTION_SYSTEM,
          tools: [],
          silentStream: true,
        });
        summaryHost.items = [provider.user([{ type: "input_text", text: content }])];
        const resp = await this.callModel(summaryHost, {
          begin: () => {},
          fail: () => {},
        });
        this.account(resp, { emitUsage: false, purpose: "compaction" });
        const { calls, text: reply } = provider.digest(resp, false);
        const refused =
          Boolean(resp.refusal) ||
          resp.stop_reason === "refusal" ||
          (Array.isArray(resp.output) &&
            resp.output.some(
              (item) =>
                item &&
                typeof item === "object" &&
                Array.isArray((item as TranscriptItem).content) &&
                ((item as TranscriptItem).content as unknown[]).some(
                  (part) => part && typeof part === "object" && (part as TranscriptItem).type === "refusal",
                ),
            ));
        if (resp.status !== "completed" || calls.length > 0 || !reply.trim() || refused) {
          throw new Error("the summary was empty, incomplete, refused, or contained tool calls");
        }
        parts.push(
          (task.split ? "## Current Task (Early Messages)\n" : "") + reply.trim(),
        );
      }
      summary = parts.join("\n\n");
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      this.meta.last_context_tokens = lastContext;
      this.meta.compaction_usage = compactionUsage;
      const message =
        error instanceof ModelError ? failureText(error, cfg) : error instanceof Error ? error.message : String(error);
      this.store.journal("compaction_failed", { error: message, reason });
      this.emitStatus("上下文压缩失败", message);
      return false;
    } finally {
      this.meta.last_context_tokens = lastContext;
      this.meta.compaction_usage = compactionUsage;
      this.store.saveMeta(this.meta);
    }
    if (this.controller!.signal.aborted) throw new CancelledError();
    const replacement: TranscriptItem[] = [
      provider.user([
        {
          type: "input_text",
          text: `${COMPACTION_PREFIX}${summary}${COMPACTION_SUFFIX}`,
        },
      ]),
      ...prepared.kept,
    ];
    if (!summary || estimateTokens(replacement) >= estimateTokens(originalItems)) {
      this.store.journal("compaction_failed", {
        error: "the summary would not reduce the context",
        reason,
      });
      this.emitStatus("上下文压缩失败", "摘要未能有效缩减上下文，保留原上下文");
      return false;
    }
    try {
      this.store.verifyUnchanged();
    } catch (error) {
      this.store.journal("compaction_failed", {
        error: error instanceof Error ? error.message : String(error),
        reason,
      });
      this.emitStatus("上下文压缩失败", "检测到上下文被外部修改，保留编辑后的上下文");
      return false;
    }
    if (this.meta.transcript_sha !== originalSha) {
      this.store.journal("compaction_failed", {
        error: "the transcript changed while summarizing; kept the edit",
        reason,
      });
      return false;
    }
    // Archive the pre-compaction transcript both as an immutable generation
    // (for forks at old turns) and as a readable output snapshot.
    this.store.archiveGeneration(
      this.meta,
      originalItems,
      `compaction:${reason}`,
      provider.name,
    );
    const archiveName = `compaction-${String(this.meta.turn).padStart(4, "0")}-${crypto.randomUUID().slice(0, 8)}.json`;
    const archivePath = this.store.writeOutput(
      archiveName,
      `${JSON.stringify({ items: originalItems, sha256: originalSha }, null, 1)}\n`,
    );
    this.trace.edit(this.meta.turn, "compaction", originalItems, replacement);
    this.items = replacement;
    this.requestEnds = [];
    this.meta.compaction_usage = null;
    this.store.save(this.items, this.meta, { good: true });
    this.store.journal("compaction", {
      tokens_before: before,
      estimated_tokens_after: contextTokens({
        cfg,
        items: this.items,
        prompt: host.prompt,
        tools: host.tools as unknown[],
        provider,
        meta: this.meta,
      }),
      old_items: originalItems.length,
      new_items: replacement.length,
      archive: archivePath,
      reason,
      fallback: !opts.enabled,
    });
    this.emitStatus(
      "上下文已压缩",
      `已将较早历史压缩为摘要（${originalItems.length} → ${replacement.length} 条，原因：${reason}）。`,
    );
    return true;
  }

  private invalidToolCall(name: string, args: unknown): string | null {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return `${name}: arguments must be a JSON object; nothing was run`;
    }
    if (name === "bash") {
      const record = args as Record<string, unknown>;
      if (typeof record.command !== "string" || record.command.trim().length === 0) {
        return `bash: missing or invalid argument command; nothing was run. Received: ${JSON.stringify(args).slice(0, 500)}`;
      }
    }
    return null;
  }

  private async runToolCall(
    runtime: TurnRuntime,
    call: { call_id: string; name: string; arguments: string; invalid?: string | null },
    toolSeq: number,
    turnToolCount: number,
  ): Promise<{ output: string; isError: boolean }> {
    const signal = this.controller!.signal;
    let args: unknown = {};
    let invalid = call.invalid ?? null;
    if (!invalid) {
      try {
        args = JSON.parse(call.arguments || "{}");
      } catch (error) {
        invalid = `${call.name}: arguments are not valid JSON (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    if (!invalid) invalid = this.invalidToolCall(call.name, args);
    this.store.journal("tool_call", {
      tool: call.name,
      args: JSON.stringify(args).slice(0, 4000),
    });
    if (invalid) {
      this.store.journal("tool_error", { tool: call.name, error: invalid.slice(0, 3000) });
      return { output: JSON.stringify({ error: invalid }), isError: true };
    }
    const callIndex = turnToolCount + 1;
    const isBash = call.name === "bash";
    const isWebSearch = call.name === "web_search";
    const itemId = `${runtime.taskId}:${isBash ? "cmd" : isWebSearch ? "search" : "tool"}:${toolSeq}`;
    const startedAt = Date.now();
    const argsRecord = args as Record<string, unknown>;
    const command = isBash ? String(argsRecord.command ?? "") : call.name;
    const description = isBash ? String(argsRecord.description ?? "").trim() : call.name;
    const cwd = runtime.cwd;
    let terminalEmitted = false;
    const emitToolSnapshot = (
      status: string,
      extra: Record<string, unknown>,
      orbitStatus = "completed",
    ) => {
      if (terminalEmitted) return;
      terminalEmitted = true;
      const now = Date.now();
      const normalizedStatus = isWebSearch && status === "interrupted" ? "failed" : status;
      const content = isBash
        ? {
            command,
            description,
            cwd,
            status,
            exitCode: extra.exitCode ?? null,
            aggregatedOutput: extra.aggregatedOutput ?? "",
            commandActions: [],
            orbitStatus,
            orbitStartedAt: startedAt,
            orbitCompletedAt: orbitStatus === "completed" ? now : undefined,
          }
        : isWebSearch
          ? {
              query: typeof argsRecord.query === "string" ? argsRecord.query : "",
              provider:
                typeof extra.provider === "string" ? extra.provider : "tavily",
              status: normalizedStatus,
              ...(Array.isArray(extra.results) ? { results: extra.results } : {}),
              ...(typeof extra.text === "string"
                ? { text: extra.text }
                : status === "interrupted"
                  ? { text: "已中断" }
                  : {}),
              ...(extra.error !== undefined ? { error: extra.error } : {}),
              orbitStatus,
              orbitStartedAt: startedAt,
              orbitCompletedAt: orbitStatus === "completed" ? now : undefined,
            }
          : {
              server: "orbit_sessions",
              tool: call.name,
              arguments: args,
              status,
              ...extra,
              orbitStatus,
              orbitStartedAt: startedAt,
              orbitCompletedAt: orbitStatus === "completed" ? now : undefined,
            };
      this.upsertAssistantItem(
        itemId,
        isBash ? "commandExecution" : isWebSearch ? "webSearch" : "mcpToolCall",
        content,
        startedAt,
      );
    };
    if (isBash) {
      this.upsertAssistantItem(
        itemId,
        "commandExecution",
        {
          command,
          description,
          cwd,
          status: "inProgress",
          exitCode: null,
          aggregatedOutput: "",
          commandActions: [],
          orbitStatus: "running",
          orbitStartedAt: startedAt,
        },
        startedAt,
      );
    } else if (isWebSearch) {
      this.upsertAssistantItem(
        itemId,
        "webSearch",
        {
          query: typeof argsRecord.query === "string" ? argsRecord.query : "",
          provider: "tavily",
          status: "running",
          text: "",
          orbitStatus: "running",
          orbitStartedAt: startedAt,
        },
        startedAt,
      );
    } else if (call.name.startsWith("orbit_")) {
      this.upsertAssistantItem(
        itemId,
        "mcpToolCall",
        {
          server: "orbit_sessions",
          tool: call.name,
          arguments: args,
          status: "running",
          orbitStatus: "running",
          orbitStartedAt: startedAt,
        },
        startedAt,
      );
    }
    const callbacks = {
      onStart: () => {},
      onOutput: (chunk: string) => {
        if (signal.aborted) return;
        runtime.emit({
          kind: "stream_delta",
          delta: {
            sessionId: this.sessionId,
            taskId: runtime.taskId,
            itemId,
            kind: "command_output",
            delta: chunk,
          },
        });
      },
      onEnd: (info: {
        status: "completed" | "failed" | "declined" | "interrupted";
        exitCode: number | null;
        output: string;
      }) => {
        emitToolSnapshot(info.status, {
          exitCode: info.exitCode,
          aggregatedOutput: truncateUi(info.output),
          ...(info.status === "declined" ? { error: info.output } : {}),
        });
      },
    };
    try {
      const result = await runtime.toolRegistry.execute(call.name, args, callbacks, callIndex);
      if (!terminalEmitted) {
        if (isBash) {
          emitToolSnapshot(result.isError ? "failed" : "completed", {
            output: result.isError ? result.output : undefined,
            aggregatedOutput: result.isError ? truncateUi(result.output) : "",
            ...(result.isError ? { error: result.output } : {}),
          });
        } else if (isWebSearch) {
          const summary = summarizeWebSearchOutput(result.output, result.isError);
          emitToolSnapshot(result.isError ? "failed" : "completed", {
            provider: summary.provider,
            results: summary.results,
            text: summary.text,
            ...(result.isError ? { error: summary.error ?? result.output } : {}),
          });
        } else if (call.name.startsWith("orbit_")) {
          // Emit terminal state for orbit tools.
          emitToolSnapshot(result.isError ? "failed" : "completed", {
            ...(result.isError ? { error: result.output } : { result: result.output }),
          });
        }
      }
      this.store.journal("tool_end", {
        tool: call.name,
        is_error: result.isError,
      });
      return result;
    } catch (error) {
      if (error instanceof Error && error.name === "CancelledError") {
        if (!terminalEmitted) {
          emitToolSnapshot("interrupted", { command, description, cwd });
        }
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!terminalEmitted) {
        emitToolSnapshot("failed", { error: message });
      }
      this.store.journal("tool_error", { tool: call.name, error: message.slice(0, 3000) });
      return { output: JSON.stringify({ error: message }), isError: true };
    }
  }

  private interrupted(): void {
    if (!this.provider) return;
    for (const callId of this.provider.openCalls(this.items)) {
      this.items.push(this.provider.toolResult(callId, "[interrupted]"));
    }
    this.appendNote("[harness] the user interrupted your previous turn.");
    this.flushNotes();
    this.store.journal("interrupt", {});
    this.meta.status = "idle";
    this.store.save(this.items, this.meta, { good: true });
    this.store.saveMeta(this.meta);
  }

  private statusLine(): string {
    const m = this.meta;
    const cost = m.cost_known ? ` | $${m.cost_usd.toFixed(2)}` : "";
    const window =
      typeof this.cfg?.context_window === "number" && this.cfg.context_window > 0
        ? ` / ${Math.floor(this.cfg.context_window).toLocaleString("en-US")}`
        : "";
    return (
      `[harness] turn ${m.turn} | context ${m.last_context_tokens.toLocaleString("en-US")}${window} tokens | ` +
      `total in ${m.input_tokens.toLocaleString("en-US")} (cached ${m.cached_tokens.toLocaleString("en-US")}) ` +
      `out ${m.output_tokens.toLocaleString("en-US")}${cost}`
    );
  }

  async runTurn(runtime: TurnRuntime, prompt: string): Promise<TurnResult> {
    this.busy = true;
    this.activeRuntime = runtime;
    this.controller = new AbortController();
    this.attemptSeq = 0;
    this.attempt = null;
    this.currentRequest = null;
    try {
      if (!this.loaded) this.open(runtime.provider);
      this.provider = runtime.provider;
      this.cfg = runtime.cfg;
      this.ensureFormat(runtime);
      // Session config snapshot at turn boundary.
      this.config = {
        ...this.config,
        providerFormat: runtime.cfg.provider,
        model: runtime.cfg.model,
        reasoningEffort: (runtime.cfg.reasoning_effort as string | null | undefined) ?? null,
        cwd: runtime.cwd,
        approvalPolicy: runtime.approvalPolicy,
        sandboxMode: runtime.sandboxMode,
        writableRoots: runtime.writableRoots,
        developerInstructions: runtime.developerInstructions ?? null,
        updatedAt: Date.now(),
      };
      this.store.saveConfig(this.config);

      const firstTurn = this.items.length === 0;
      const contextBlock = firstTurn
        ? await buildContextBlock(runtime.cwd, {
            dataDir: runtime.dataDir,
            homeDir: runtime.homeDir,
          })
        : "";
      const userParts = buildUserParts({
        prompt,
        attachments: runtime.attachments,
        contextBlock,
      });
      this.flushNotes();
      this.items.push(this.provider!.user(userParts));
      this.store.journal("user", {
        text: prompt,
        attachments: runtime.attachments.length,
        first_turn: firstTurn,
      });
      this.meta.status = "running";
      this.store.save(this.items, this.meta, { good: true });

      return await this.runReactLoop(runtime);
    } catch (error) {
      if (error instanceof CancelledError) {
        try {
          this.interrupted();
          this.store.recordTurnBoundary(this.meta, runtime.taskId, this.items.length);
          this.store.saveMeta(this.meta);
        } catch {
          // Best effort during cancellation.
        }
        this.finalizeAttempt({ success: false, error });
        return {
          status: "interrupted",
          errorMessage: null,
          summary: "[interrupted]",
        };
      }
      const message =
        error instanceof TranscriptConflictError
          ? error.message
          : error instanceof ModelError
            ? failureText(error, runtime.cfg)
            : error instanceof Error
              ? error.message
              : String(error);
      this.finalizeAttempt({ success: false, error });
      this.meta.status = "idle";
      try {
        this.store.saveMeta(this.meta);
      } catch {
        // Best effort.
      }
      this.store.journal("turn_error", { error: message });
      return { status: "failed", errorMessage: message, summary: message };
    } finally {
      this.meta.status = "idle";
      try {
        this.store.saveMeta(this.meta);
      } catch {
        // Best effort.
      }
      this.activeRuntime = null;
      this.controller = null;
      this.busy = false;
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  private async runReactLoop(runtime: TurnRuntime): Promise<TurnResult> {
    const signal = this.controller!.signal;
    const startTurn = this.meta.turn;
    const maxTurns = typeof this.cfg!.max_turns === "number" ? this.cfg!.max_turns : 1000;
    let emptyReplies = 0;
    let overflowCompacted = false;
    let progress: Reminder | null = this.cfg!.progress_updates === true ? new Reminder() : null;
    let toolSeq = 0;

    const recordBoundary = () => {
      this.store.recordTurnBoundary(this.meta, runtime.taskId, this.items.length);
      try {
        this.store.save(this.items, this.meta, { good: true });
      } catch (error) {
        if (error instanceof TranscriptConflictError) throw error;
      }
      this.store.journal("turn_end", {
        task: runtime.taskId,
        items: this.items.length,
        generation: this.meta.generation,
      });
    };

    while (true) {
      const m = this.meta;
      if (m.turn - startTurn >= maxTurns) {
        recordBoundary();
        return {
          status: "failed",
          errorMessage: `max_turns=${maxTurns} reached`,
          summary: `max_turns=${maxTurns} reached`,
        };
      }
      if (typeof this.cfg!.max_cost_usd === "number" && m.cost_usd >= this.cfg!.max_cost_usd) {
        recordBoundary();
        return {
          status: "failed",
          errorMessage: `max_cost_usd=${this.cfg!.max_cost_usd} reached`,
          summary: `max_cost_usd=${this.cfg!.max_cost_usd} reached`,
        };
      }
      if (signal.aborted) throw new CancelledError();
      this.flushNotes();
      m.turn += 1;

      const makeHost = (): ProviderHost =>
        this.buildHost({
          prompt: runtime.systemPrompt,
          tools: runtime.toolRegistry.specs(),
          onStream: (kind, data) => this.onStreamEvent(kind, data),
        });

      if (!overflowCompacted) {
        const compacted = await this.compactContext(false, makeHost);
        if (compacted) {
          // Items changed; notes/host will be rebuilt next call.
        }
      }
      if (typeof this.cfg!.max_cost_usd === "number" && m.cost_usd >= this.cfg!.max_cost_usd) {
        recordBoundary();
        return {
          status: "failed",
          errorMessage: `max_cost_usd=${this.cfg!.max_cost_usd} reached`,
          summary: `max_cost_usd=${this.cfg!.max_cost_usd} reached`,
        };
      }
      if (progress) {
        const note = progress.note();
        if (note) {
          this.appendNote(note);
          this.flushNotes();
          this.store.journal("progress_reminder", { count: progress.sent });
          this.store.save(this.items, this.meta, { good: true });
        }
      }

      let host = makeHost();
      const compactionWasEnabled = compactionSettings(this.cfg!).enabled;
      const checkpoint = compactionWasEnabled
        ? usageCheckpoint(this.compactionHost(host))
        : null;

      let resp: NormalizedResponse | null = null;
      let recoveryReasoningUsed = false;
      let recoveryImageUsed = false;
      let recoveryLastGoodUsed = false;
      let recoveryLoop = true;
      while (recoveryLoop) {
        recoveryLoop = false;
        host = makeHost();
        try {
          resp = await this.callModel(host, {
            begin: () => {
              this.beginAttempt();
            },
            fail: () => {
              this.finalizeAttempt({ success: false });
            },
          });
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          const modelError = error instanceof ModelError ? error : toModelError(error);
          // Effort validation errors cannot be repaired by rewriting the conversation.
          if (modelError.status === 400 && /\beffort\b|\breasoning_effort\b/iu.test(modelError.body)) {
            this.finalizeAttempt({ success: false, error });
            recordBoundary();
            return {
              status: "failed",
              errorMessage: failureText(modelError, this.cfg!),
              summary: failureText(modelError, this.cfg!),
            };
          }
          if (isOverflow(modelError)) {
            if (!overflowCompacted) {
              const compacted = await this.compactContext(true, makeHost);
              if (compacted) {
                overflowCompacted = true;
                recoveryLoop = true;
                continue;
              }
            }
            const window =
              typeof this.cfg!.context_window === "number"
                ? ` of ${this.cfg!.context_window.toLocaleString("en-US")}`
                : "";
            const message =
              `the context no longer fits the model's window${window} tokens ` +
              `(last request: ${m.last_context_tokens.toLocaleString("en-US")} tokens before this turn)`;
            recordBoundary();
            return { status: "failed", errorMessage: message, summary: message };
          }
          if (!recoveryLastGoodUsed && modelError.rejectsTranscriptEdit()) {
            const lastGood = this.store.loadLastGood();
            if (lastGood && JSON.stringify(lastGood) !== JSON.stringify(this.items)) {
              recoveryLastGoodUsed = true;
              this.items = lastGood;
              this.appendNote(
                `[harness] the API rejected the transcript (HTTP ${modelError.status}); the last accepted transcript was restored. Error: ${modelError.body.slice(0, 1500)}`,
              );
              this.flushNotes();
              this.store.journal("transcript_revert", { error: modelError.body.slice(0, 1500) });
              this.store.save(this.items, this.meta, { good: true });
              this.emitStatus("已恢复上下文快照", "接口拒绝了当前上下文，已恢复上次被接受的版本。");
              recoveryLoop = true;
              continue;
            }
          }
          if (modelError.status === 400 && isUnpairedError(modelError.body) && this.repairToolPairs() > 0) {
            recoveryLoop = true;
            continue;
          }
          const rejectedImage =
            ((modelError.status === 400 || modelError.status === 422) &&
              (/\b(?:image|vision|multimodal)\b/iu.test(modelError.body) ||
                imageInputError(modelError.body))) ||
            (modelError.status === 200 && imageInputError(modelError.body));
          if (rejectedImage && !recoveryImageUsed && this.provider!.stripImages(this.items) > 0) {
            recoveryImageUsed = true;
            if (modelError.status === 400 || modelError.status === 422) {
              this.appendNote(
                `[harness] the API rejected an attached image (HTTP ${modelError.status}), so every image attached so far was removed from your transcript. Error: ${modelError.body.slice(0, 1000)}`,
              );
            }
            this.flushNotes();
            this.store.journal("image_strip", { error: modelError.body.slice(0, 1000) });
            this.store.save(this.items, this.meta, { good: true });
            this.emitStatus("已移除无效图片", "接口拒绝了图片附件，已从上下文移除并重试。");
            recoveryLoop = true;
            continue;
          }
          if (
            modelError.status === 400 &&
            /reasoning|encrypted|thinking|signature|thought/iu.test(modelError.body) &&
            !recoveryReasoningUsed &&
            this.provider!.stripReasoning(this.items) > 0
          ) {
            recoveryReasoningUsed = true;
            this.appendNote(
              `[harness] the API rejected earlier reasoning items (HTTP 400), so they were removed from your transcript. Error: ${modelError.body.slice(0, 1000)}`,
            );
            this.flushNotes();
            this.store.journal("reasoning_strip", { error: modelError.body.slice(0, 1000) });
            this.store.save(this.items, this.meta, { good: true });
            this.emitStatus("已移除无效推理上下文", "接口拒绝了此前的推理块，已移除并重试。");
            recoveryLoop = true;
            continue;
          }
          if (
            modelError.code === "context_length_exceeded" ||
            /context (?:length|window)|maximum context|prompt is too long|input token count.*exceeds|exceeded the model's context size/iu.test(
              modelError.body,
            )
          ) {
            const window =
              typeof this.cfg!.context_window === "number"
                ? ` of ${this.cfg!.context_window.toLocaleString("en-US")}`
                : "";
            const message =
              `the context no longer fits the model's window${window} tokens ` +
              `(last request: ${m.last_context_tokens.toLocaleString("en-US")} tokens before this turn)`;
            recordBoundary();
            return { status: "failed", errorMessage: message, summary: message };
          }
          const message =
            modelError.code === USAGE_LIMIT_CODE
              ? "Usage limit reached for this account"
              : failureText(modelError, this.cfg!);
          recordBoundary();
          return { status: "failed", errorMessage: message, summary: message };
        }
        if (resp) break;
      }
      if (!resp) {
        const message = "no model response was received";
        recordBoundary();
        return { status: "failed", errorMessage: message, summary: message };
      }
      const response = resp;
      const attempt = this.attempt;
      // Successful attempt followed by refusal discards all output.
      const refusal = this.handleRefusal(response);
      if (refusal) {
        if (attempt) attempt.finalized = true; // drop output without publishing snapshots
        this.finalizeAttempt({ success: false });
        this.meta.status = "idle";
        this.store.save(this.items, this.meta, { good: true });
        recordBoundary();
        return { status: "failed", errorMessage: refusal, summary: refusal };
      }
      this.account(response, { emitUsage: true });
      overflowCompacted = false;
      if (checkpoint) {
        this.meta.compaction_usage = {
          ...checkpoint,
          tokens: this.meta.last_context_tokens,
        };
      }
      const { items: newItems, calls, text: reply } = this.provider!.digest(
        response,
        this.cfg!.keep_reasoning_items !== false,
      );
      const isFinalReply = calls.length === 0 && response.status !== "incomplete";
      this.finalizeAttempt({
        success: true,
        final: isFinalReply,
        replyText: reply,
      });

      if (!calls.length && !reply.trim() && response.status !== "incomplete") {
        emptyReplies += 1;
        for (const item of newItems) {
          if (item.role === "user") this.items.push(item);
        }
        this.store.save(this.items, this.meta, { good: true });
        this.store.saveMeta(this.meta);
        if (emptyReplies >= 3) {
          const message =
            "the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received";
          recordBoundary();
          return { status: "failed", errorMessage: message, summary: message };
        }
        this.store.journal("model_retry", {
          reason: "the model sent an empty reply",
          attempt: emptyReplies,
          layer: "empty",
        });
        await sleepWithCancel(200, signal);
        continue;
      }
      emptyReplies = 0;
      progress?.observe(reply);
      this.items.push(...newItems);
      if (response.status === "incomplete") {
        this.appendNote(
          `[harness] the model response was cut off: ${JSON.stringify(response.incomplete_details ?? null)}`,
        );
      }
      if (reply) this.store.journal("assistant", { text: reply });
      if (response.input_transformations) {
        this.store.journal("input_transformations", {
          entries: response.input_transformations,
        });
      }
      let toolCount = 0;
      for (const call of calls) {
        if (signal.aborted) throw new CancelledError();
        toolSeq += 1;
        toolCount += 1;
        this.meta.tool_calls += 1;
        const result = await this.runToolCall(runtime, call, toolSeq, toolCount - 1);
        if (call.name === "bash") {
          this.meta.bash_calls += 1;
          this.store.journal("tool_result", {
            tool: "bash",
            is_error: result.isError,
            chars: result.output.length,
          });
        }
        this.items.push(this.provider!.toolResult(call.call_id, result.output, result.isError));
      }
      this.flushNotes();
      if (this.cfg!.status_line !== false) {
        this.appendNote(this.statusLine());
        this.flushNotes();
      }
      this.store.save(this.items, this.meta, { good: true });
      this.store.saveMeta(this.meta);
      if (isFinalReply) {
        recordBoundary();
        return { status: "completed", errorMessage: null, summary: reply };
      }
    }
  }

  /** Deterministic fork source for one turn boundary. */
  forkSource(turnId: string): ForkSource {
    return TranscriptStore.readForkSource(this.store, turnId);
  }

  static convertForFork(
    items: TranscriptItem[],
    srcFormat: import("./types").ProviderFormat,
    dstFormat: import("./types").ProviderFormat,
  ): { items: TranscriptItem[]; converted: boolean } {
    if (srcFormat === dstFormat) return { items, converted: false };
    const converted = convert(items, srcFormat, dstFormat);
    if (!converted) {
      throw new Error(
        `无法将分支上下文从 ${FORMAT_NAMES[srcFormat]} 转换为 ${FORMAT_NAMES[dstFormat]}`,
      );
    }
    return { items: converted, converted: true };
  }
}

export const loopInternals = {
  buildSystemPrompt,
  truncateUi,
};
