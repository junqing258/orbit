/** Provider model discovery, metadata completion and protocol-specific connection probes. */
import zlib from "node:zlib";

import type {
  ProviderFormat,
  ProviderModel,
  ProviderTestResult,
} from "../types";
import {
  isChatGptCodexBaseUrl,
  readCodexClientVersion,
} from "../providers/codex-oauth";
import { contextWindowFor } from "./pricing";
import {
  readResponseText,
  transportRequest,
  TransportError,
} from "./transport";
import type { TransportConfig } from "./types";

export interface ProviderCatalogConfig {
  baseUrl: string;
  apiKey: string | null;
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
  defaultModel?: string | null;
  models?: ProviderModel[];
  transport?: TransportConfig;
  connectTimeoutMs?: number;
}

export function builtinReasoningLevels(model: string): string[] {
  const lower = model.toLowerCase();
  if (
    /(?:gpt-5|o3|o4|claude|gemini|deepseek|kimi|qwen|glm|minimax|grok)/u.test(lower)
  ) {
    return ["low", "medium", "high"];
  }
  return [];
}

export function apiBaseFor(baseUrl: string, format: ProviderFormat): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (format === "anthropic") {
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  }
  return trimmed;
}

export function authHeaders(options: {
  apiKey?: string | null;
  authMode?: "bearer" | "x-api-key" | "none";
  headers?: Record<string, string>;
}): Record<string, string> {
  const mode = options.authMode ?? "bearer";
  const key = options.apiKey?.trim();
  const out: Record<string, string> = {};
  if (key && mode === "bearer") out.Authorization = `Bearer ${key}`;
  else if (key && mode === "x-api-key") out["x-api-key"] = key;
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

function enrichModel(model: ProviderModel): ProviderModel {
  return {
    ...model,
    reasoningLevels:
      model.reasoningLevels && model.reasoningLevels.length > 0
        ? model.reasoningLevels
        : builtinReasoningLevels(model.id),
    contextWindow:
      typeof model.contextWindow === "number" && model.contextWindow > 0
        ? model.contextWindow
        : contextWindowFor(model.id),
  };
}

function pushUnique(models: ProviderModel[], candidate: ProviderModel): void {
  const id = candidate.id.trim();
  if (!id) return;
  const existing = models.find((model) => model.id === id);
  if (existing) {
    if (existing.source === "configured" && candidate.source === "remote") {
      // Keep the configured origin when the same model is also discovered remotely.
    } else if (!existing.source && candidate.source) {
      existing.source = candidate.source;
    }
    if (existing.displayName == null && candidate.displayName != null) {
      existing.displayName = candidate.displayName;
    }
    if (existing.reasoningLevels.length === 0 && candidate.reasoningLevels.length > 0) {
      existing.reasoningLevels = candidate.reasoningLevels;
    }
    if (existing.contextWindow == null && candidate.contextWindow != null) {
      existing.contextWindow = candidate.contextWindow;
    }
    if (
      existing.autoCompactTokenLimit == null &&
      candidate.autoCompactTokenLimit != null
    ) {
      existing.autoCompactTokenLimit = candidate.autoCompactTokenLimit;
    }
    return;
  }
  models.push(enrichModel(candidate));
}

function parseModelItem(item: unknown): ProviderModel | null {
  if (typeof item === "string") {
    const id = item.trim();
    return id
      ? enrichModel({
          id,
          displayName: null,
          reasoningLevels: [],
          contextWindow: null,
          source: "remote",
        })
      : null;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  if (record.visibility === "hide" || record.supported_in_api === false) return null;
  const rawId = record.id ?? record.slug ?? record.model ?? record.name;
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  const id = rawId.trim();
  const displayRaw = record.display_name ?? record.displayName;
  const displayName =
    typeof displayRaw === "string" && displayRaw.trim() && displayRaw.trim() !== id
      ? displayRaw.trim()
      : null;
  const reasoningLevels = Array.isArray(record.supported_reasoning_levels)
    ? record.supported_reasoning_levels
        .map((entry) => {
          if (typeof entry === "string") return entry.trim().toLowerCase();
          if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            const effort = (entry as Record<string, unknown>).effort;
            return typeof effort === "string" ? effort.trim().toLowerCase() : "";
          }
          return "";
        })
        .filter((entry) => entry.length > 0)
    : [];
  const contextRaw =
    record.context_window ??
    record.contextWindow ??
    record.context_length ??
    record.max_context_length ??
    record.max_model_len;
  const contextWindow =
    typeof contextRaw === "number" && contextRaw > 0 ? contextRaw : null;
  return enrichModel({
    id,
    displayName,
    reasoningLevels,
    contextWindow,
    source: "remote",
  });
}

async function readDecodedBody(
  body: AsyncIterable<Buffer>,
  encoding: string | undefined,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks);
  const enc = (encoding ?? "").toLowerCase().trim();
  if (enc === "gzip") return zlib.gunzipSync(raw).toString("utf8");
  if (enc === "deflate") return zlib.inflateSync(raw).toString("utf8");
  if (enc === "br") return zlib.brotliDecompressSync(raw).toString("utf8");
  return raw.toString("utf8");
}

async function getJson(
  url: string,
  headers: Record<string, string>,
  transport: TransportConfig | undefined,
  timeoutMs: number,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await transportRequest({
    url,
    method: "GET",
    headers: {
      "Accept-Encoding": "gzip, deflate, br",
      ...headers,
    },
    transport,
    connectTimeoutMs: timeoutMs,
    firstByteTimeoutMs: timeoutMs,
    totalTimeoutMs: timeoutMs,
    maxRedirects: 0,
  });
  const text = await readDecodedBody(response.body, response.headers["content-encoding"]);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

export async function listRemoteModels(
  config: ProviderCatalogConfig,
): Promise<ProviderModel[]> {
  const format = config.apiFormat ?? "openai-responses";
  const base = apiBaseFor(config.baseUrl, format);
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...authHeaders({
      ...config,
      authMode: config.authMode ?? (format === "anthropic" ? "x-api-key" : "bearer"),
    }),
  };
  if (format === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
  }
  const out: ProviderModel[] = [];
  try {
    if (format === "anthropic") {
      let afterId: string | null = null;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 20; page += 1) {
        const query = new URLSearchParams({ limit: "1000" });
        if (afterId) query.set("after_id", afterId);
        const { status, body } = await getJson(
          `${base}/models?${query.toString()}`,
          headers,
          config.transport,
          10_000,
        );
        if (status < 200 || status >= 300) break;
        const record = (body as Record<string, unknown>) ?? {};
        const data = Array.isArray(record.data) ? record.data : [];
        for (const item of data) {
          const model = parseModelItem(item);
          if (model) pushUnique(out, model);
        }
        const hasMore = record.has_more === true;
        const lastId = typeof record.last_id === "string" ? record.last_id : null;
        if (!hasMore || !lastId || seenCursors.has(lastId)) break;
        seenCursors.add(lastId);
        afterId = lastId;
      }
      return out;
    }
    const modelsUrl = isChatGptCodexBaseUrl(base)
      ? `${base}/models?client_version=${encodeURIComponent(readCodexClientVersion())}`
      : `${base}/models`;
    const { status, body } = await getJson(
      modelsUrl,
      headers,
      config.transport,
      10_000,
    );
    if (status < 200 || status >= 300) return [];
    const record = (body as Record<string, unknown>) ?? {};
    const items = Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.models)
        ? record.models
        : [];
    for (const item of items) {
      const model = parseModelItem(item);
      if (model) pushUnique(out, model);
    }
    return out;
  } catch {
    return [];
  }
}

export function mergeModelCatalog(
  configured: ProviderModel[],
  remote: ProviderModel[],
  defaultModel: string | null,
): ProviderModel[] {
  const models: ProviderModel[] = [];
  for (const model of configured) {
    pushUnique(models, enrichModel({ ...model, source: model.source ?? "configured" }));
  }
  const trimmedDefault = defaultModel?.trim();
  if (trimmedDefault && !models.some((model) => model.id === trimmedDefault)) {
    models.unshift(
      enrichModel({
        id: trimmedDefault,
        displayName: null,
        reasoningLevels: [],
        contextWindow: null,
        source: "configured",
      }),
    );
  }
  for (const model of remote) pushUnique(models, enrichModel(model));
  return models;
}

function minimalRequestBody(
  format: ProviderFormat,
  model: string,
  baseUrl = "",
): Record<string, unknown> {
  if (format === "anthropic") {
    return {
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    };
  }
  if (format === "openai-chat") {
    return {
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
      stream: false,
    };
  }
  if (isChatGptCodexBaseUrl(baseUrl)) {
    return {
      model,
      instructions: "Reply with OK.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] }],
      store: false,
      stream: true,
    };
  }
  return {
    model,
    input: "ping",
    max_output_tokens: 16,
    store: false,
    stream: false,
  };
}

function endpointForProbe(baseUrl: string, format: ProviderFormat): string {
  const base = apiBaseFor(baseUrl, format);
  if (format === "anthropic") return `${base}/messages`;
  if (format === "openai-chat") return `${base}/chat/completions`;
  return `${base}/responses`;
}

function defaultProbeModel(config: ProviderCatalogConfig, format: ProviderFormat): string {
  return (
    config.defaultModel?.trim() ||
    config.models?.[0]?.id ||
    (format === "anthropic"
      ? "claude-haiku-4-5"
      : format === "openai-chat"
        ? "gpt-4o-mini"
        : "gpt-5.3-codex")
  );
}

/** Protocol-specific minimal probe: models endpoint first, then a tiny completion on 404/405. */
export async function probeProvider(
  config: ProviderCatalogConfig,
): Promise<ProviderTestResult> {
  const started = performance.now();
  const format = config.apiFormat ?? "openai-responses";
  if (!config.baseUrl.trim()) {
    return { ok: false, statusCode: null, latencyMs: 0, message: "Base URL 不能为空" };
  }
  const base = apiBaseFor(config.baseUrl, format);
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...authHeaders({
      ...config,
      authMode: config.authMode ?? (format === "anthropic" ? "x-api-key" : "bearer"),
    }),
  };
  if (format === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
  }
  const listPath =
    format === "anthropic"
      ? `${base}/models?limit=1`
      : isChatGptCodexBaseUrl(base)
        ? `${base}/models?client_version=${encodeURIComponent(readCodexClientVersion())}`
        : `${base}/models`;
  let statusCode: number | null = null;
  try {
    const listResponse = await transportRequest({
      url: listPath,
      method: "GET",
      headers: {
        "Accept-Encoding": "gzip, deflate, br",
        ...headers,
      },
      transport: config.transport,
      connectTimeoutMs: 10_000,
      firstByteTimeoutMs: 10_000,
      totalTimeoutMs: 15_000,
      maxRedirects: 0,
    });
    statusCode = listResponse.status;
    listResponse.abort();
    if (statusCode >= 200 && statusCode < 300) {
      return {
        ok: true,
        statusCode,
        latencyMs: Math.round(performance.now() - started),
        message: `连接成功 (HTTP ${statusCode})`,
      };
    }
    if (![404, 405, 501].includes(statusCode)) {
      return {
        ok: false,
        statusCode,
        latencyMs: Math.round(performance.now() - started),
        message: `服务端返回 HTTP ${statusCode}，请检查 Base URL 或凭据`,
      };
    }
    // Some gateways do not expose GET /models: probe with a minimal completion.
    const body = minimalRequestBody(format, defaultProbeModel(config, format), config.baseUrl);
    const requestHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...authHeaders({
        ...config,
        authMode: config.authMode ?? (format === "anthropic" ? "x-api-key" : "bearer"),
      }),
    };
    if (format === "anthropic") requestHeaders["anthropic-version"] = "2023-06-01";
    const response = await transportRequest({
      url: endpointForProbe(config.baseUrl, format),
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
      transport: config.transport,
      connectTimeoutMs: 10_000,
      firstByteTimeoutMs: 10_000,
      totalTimeoutMs: 10_000,
      maxRedirects: 0,
    });
    const text = await readResponseText(response.body);
    statusCode = response.status;
    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      statusCode,
      latencyMs: Math.round(performance.now() - started),
      message: ok
        ? `连接成功 (HTTP ${statusCode})`
        : `服务端返回 HTTP ${statusCode}，请检查 Base URL、模型或凭据${text ? `：${text.slice(0, 120)}` : ""}`,
    };
  } catch (error) {
    const message =
      error instanceof TransportError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      ok: false,
      statusCode,
      latencyMs: Math.round(performance.now() - started),
      message: `连接失败: ${message}`,
    };
  }
}

export const catalogInternals = {
  parseModelItem,
  enrichModel,
  endpointForProbe,
  defaultProbeModel,
};
