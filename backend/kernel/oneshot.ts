/** Single tool-less provider call used by next-step suggestions and similar one-offs. */
import { getProvider } from "./providers";
import { HttpStatusError } from "./providers/base";
import type { KernelConfig, ProviderHost, TranscriptItem } from "./types";

export async function oneShotCompletion(options: {
  cfg: KernelConfig;
  prompt: string;
  items: TranscriptItem[];
  maxOutputTokens?: number;
  timeoutMs?: number;
}): Promise<string | null> {
  const provider = getProvider(options.cfg.provider);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 25_000,
  );
  timer.unref?.();
  try {
    let apiKey = options.cfg.apiKey ?? null;
    let headers = options.cfg.headers ? { ...options.cfg.headers } : undefined;
    if (options.cfg.resolveAuth) {
      const fresh = await options.cfg.resolveAuth(false);
      if (fresh) {
        apiKey = fresh.apiKey;
        if (fresh.headers && Object.keys(fresh.headers).length > 0) {
          headers = { ...(headers ?? {}), ...fresh.headers };
        }
      }
    }
    const host: ProviderHost = {
      cfg: {
        ...options.cfg,
        apiKey,
        headers,
        stream: true,
        max_output_tokens:
          options.maxOutputTokens ?? options.cfg.max_output_tokens ?? 512,
        parallel_tool_calls: true,
        request_extra: {},
      },
      items: options.items,
      prompt: options.prompt,
      tools: [],
      meta: { session_id: options.cfg.sessionId ?? "oneshot" },
      request_ends: [],
      signal: controller.signal,
      _check_cancel() {
        if (controller.signal.aborted) throw new Error("suggestion request timed out");
      },
      _on_stream() {},
      sending() {},
    };
    let response;
    try {
      response = await provider.send(host, apiKey, "api_key");
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 401 && options.cfg.resolveAuth) {
        const fresh = await options.cfg.resolveAuth(true);
        if (fresh) {
          apiKey = fresh.apiKey;
          host.cfg.apiKey = fresh.apiKey;
          if (fresh.headers && Object.keys(fresh.headers).length > 0) {
            host.cfg.headers = { ...(host.cfg.headers ?? {}), ...fresh.headers };
          }
          response = await provider.send(host, apiKey, "api_key");
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
    if (response.status !== "completed") return null;
    const { text, calls } = provider.digest(response, false);
    if (calls.length > 0) return null;
    return text;
  } finally {
    clearTimeout(timer);
  }
}
