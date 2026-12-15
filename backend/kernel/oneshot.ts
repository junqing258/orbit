/** Single tool-less provider call used by next-step suggestions and similar one-offs. */
import { getProvider } from "./providers";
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
    const host: ProviderHost = {
      cfg: {
        ...options.cfg,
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
    const response = await provider.send(host, options.cfg.apiKey ?? null, "api_key");
    if (response.status !== "completed") return null;
    const { text, calls } = provider.digest(response, false);
    if (calls.length > 0) return null;
    return text;
  } finally {
    clearTimeout(timer);
  }
}
