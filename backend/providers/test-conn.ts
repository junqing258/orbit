import type { ProviderModel, ProviderTestResult } from "../types";
import { errorMessage, redactSecrets } from "../util";

function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export async function testProviderConnection(
  baseUrl: string,
  apiKey: string | null,
): Promise<ProviderTestResult> {
  const start = performance.now();
  const trimmed = normalizeBase(baseUrl);
  if (trimmed.length === 0) {
    return { ok: false, statusCode: null, latencyMs: 0, message: "Base URL 不能为空" };
  }
  const headers: Record<string, string> = {};
  if (apiKey && apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  try {
    const response = await fetch(`${trimmed}/models`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    const code = response.status;
    const ok = response.ok;
    return {
      ok,
      statusCode: code,
      latencyMs: Math.round(performance.now() - start),
      message: ok
        ? `连接成功 (HTTP ${code})`
        : `服务端返回 HTTP ${code}，请检查 Base URL 或 API Key`,
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: Math.round(performance.now() - start),
      message: redactSecrets(`连接失败: ${errorMessage(error)}`),
    };
  }
}

/** Fetches available model IDs from an OpenAI-compatible `GET {base_url}/models`
 * endpoint. Returns an empty list on timeout, network error or non-2xx status. */
export async function fetchProviderModels(
  baseUrl: string,
  apiKey: string | null | undefined,
): Promise<ProviderModel[]> {
  const trimmed = normalizeBase(baseUrl);
  if (trimmed.length === 0) return [];
  const headers: Record<string, string> = {};
  const key = apiKey?.trim();
  if (key && key.length > 0) headers.Authorization = `Bearer ${key}`;
  let body: unknown;
  try {
    const response = await fetch(`${trimmed}/models`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return [];
    body = await response.json();
  } catch {
    return [];
  }
  const root = body as Record<string, unknown> | null;
  const items = Array.isArray(root?.data)
    ? root.data
    : Array.isArray(root?.models)
      ? root.models
      : null;
  if (!items) return [];
  const out: ProviderModel[] = [];
  for (const item of items) {
    let id: string | null = null;
    let object: Record<string, unknown> | null = null;
    if (typeof item === "string") {
      id = item.trim() || null;
    } else if (item && typeof item === "object") {
      object = item as Record<string, unknown>;
      const raw = object.id ?? object.model;
      id = typeof raw === "string" ? raw.trim() || null : null;
    }
    if (!id) continue;
    if (out.some((model) => model.id === id)) continue;
    const rawDisplay = object?.displayName ?? object?.name;
    const displayName =
      typeof rawDisplay === "string" &&
      rawDisplay.trim().length > 0 &&
      rawDisplay.trim() !== id
        ? rawDisplay.trim()
        : null;
    const rawContext =
      object?.context_window ?? object?.contextWindow ?? object?.max_model_len;
    const contextWindow =
      typeof rawContext === "number" && rawContext > 0 ? rawContext : null;
    const rawAuto =
      object?.auto_compact_token_limit ?? object?.autoCompactTokenLimit;
    const autoCompactTokenLimit =
      typeof rawAuto === "number" && rawAuto > 0 ? rawAuto : null;
    out.push({
      id,
      displayName,
      reasoningLevels: [],
      contextWindow,
      autoCompactTokenLimit,
    });
  }
  return out;
}
