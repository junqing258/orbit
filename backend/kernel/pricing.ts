import type { Pricing } from "./types";

function perMillion(
  input: number,
  cached: number,
  write: number,
  output: number,
): Pricing {
  return {
    input: input / 1e6,
    cached_input: cached / 1e6,
    cache_write: write / 1e6,
    output: output / 1e6,
  };
}

export const LONG_CONTEXT_ABOVE = 272_000;

/** USD per token; unknown models show no cost instead of a wrong one. */
export const PRICING: Record<string, Pricing> = {
  "gpt-6.2-astra": { ...perMillion(8, 0.4, 10, 40), long: perMillion(16, 0.8, 20, 60) },
  "gpt-6.2-sol": { ...perMillion(2, 0.1, 2.5, 10), long: perMillion(4, 0.2, 5, 15) },
  "gpt-6.1-sol": { ...perMillion(2, 0.1, 2.5, 10), long: perMillion(4, 0.2, 5, 15) },
  "gpt-6.1-terra": { ...perMillion(1, 0.05, 1.25, 5), long: perMillion(2, 0.1, 2.5, 7.5) },
  "gpt-6-astra": { ...perMillion(10, 1, 12.5, 50), long: perMillion(20, 2, 25, 75) },
  "gpt-6-sol": { ...perMillion(2, 0.2, 2.5, 10), long: perMillion(4, 0.4, 5, 15) },
  "gpt-6-luna": { ...perMillion(0.1, 0.01, 0.125, 0.5), long: perMillion(0.2, 0.02, 0.25, 0.75) },
  "gpt-5.6-sol": { ...perMillion(4, 0.4, 5, 20), long: perMillion(8, 0.8, 10, 30) },
  "gpt-5.6-terra": { ...perMillion(2, 0.2, 2.5, 12), long: perMillion(4, 0.4, 5, 18) },
  "gpt-5.6-luna": { ...perMillion(0.2, 0.02, 0.25, 1.2), long: perMillion(0.4, 0.04, 0.5, 1.8) },
  "gpt-5.3-codex": perMillion(1.25, 0.125, 1.25, 10),
  "gpt-5.4": perMillion(2.5, 0.25, 2.5, 15),
  "o3": perMillion(2, 0.5, 2, 8),
  "claude-fable-5-2": perMillion(8, 0.2, 10, 40),
  "claude-fable-5-1": perMillion(10, 0.25, 12.5, 50),
  "claude-fable-5": perMillion(10, 1, 12.5, 50),
  "claude-opus-5-5": perMillion(4, 0.2, 5, 20),
  "claude-opus-5": perMillion(5, 0.5, 6.25, 25),
  "claude-opus-4-8": perMillion(5, 0.5, 6.25, 25),
  "claude-opus-4-7": perMillion(5, 0.5, 6.25, 25),
  "claude-opus-4-6": perMillion(5, 0.5, 6.25, 25),
  "claude-sonnet-4-6": perMillion(3, 0.3, 3.75, 15),
  "claude-sonnet-5-5": perMillion(2, 0.2, 2.5, 10),
  "claude-sonnet-5": perMillion(2, 0.2, 2.5, 10),
  "claude-haiku-5-5": {
    ...perMillion(0.1, 0.01, 0.125, 0.5),
    long: perMillion(0.5, 0.05, 0.625, 2.5),
    long_above: 100_000,
  },
  "claude-haiku-4-5": perMillion(1, 0.1, 1.25, 5),
  "claude-sonnet-4-5": perMillion(3, 0.3, 3.75, 15),
  "claude-opus-4-5": perMillion(5, 0.5, 6.25, 25),
  "gemini-4-neon": perMillion(3, 0.15, 3, 15),
  "gemini-4-hydrogen": perMillion(1.5, 0.075, 1.5, 7.5),
  "gemini-4-carbon": perMillion(2, 0.1, 2, 10),
  "gemini-4-argon": perMillion(2, 0.1, 2, 10),
  "gemini-2.5-pro": {
    ...perMillion(1.25, 0.125, 1.25, 10),
    long: perMillion(2.5, 0.25, 2.5, 15),
    long_above: 200_000,
  },
  "gemini-2.5-flash": perMillion(0.3, 0.03, 0.3, 2.5),
  "gemini-2.5-flash-lite": perMillion(0.1, 0.01, 0.1, 0.4),
  "deepseek-v4-pro": perMillion(0.66, 0.022, 0.66, 1.98),
  "deepseek-v4.1-flash": perMillion(0.15, 0.003, 0.15, 0.6),
  "deepseek-v4-flash": perMillion(0.15, 0.003, 0.15, 0.6),
  "deepseek-chat": perMillion(0.28, 0.028, 0.28, 0.42),
  "deepseek-reasoner": perMillion(0.28, 0.028, 0.28, 0.42),
  "kimi-k3.1-pro": perMillion(2, 0.2, 2, 10),
  "kimi-k3": perMillion(2, 0.2, 3, 10),
  "kimi-k2.7-code": perMillion(0.6, 0.1, 0.6, 3.5),
  "kimi-k2.6": perMillion(0.6, 0.1, 0.6, 3),
  "qwen3.8-max": perMillion(2, 0.25, 2.5, 6),
  "qwen3.8-flash": perMillion(0.15, 0.016, 0.2, 0.47),
  "glm-5.3": perMillion(1.4, 0.26, 1.4, 4.4),
  "glm-5": perMillion(1, 0.2, 1, 3.2),
  "glm-4.7": perMillion(0.6, 0.11, 0.6, 2.2),
  "minimax-m3": {
    ...perMillion(0.3, 0.06, 0.3, 1.2),
    long: perMillion(0.6, 0.12, 0.6, 2.4),
    long_above: 512_000,
  },
  "minimax-m3.1-flash": perMillion(0.15, 0.015, 0.15, 0.6),
  "mistral-large-4": perMillion(0.7, 0.07, 0.7, 2.1),
  "gpt-oss-120b": perMillion(0.15, 0.075, 0.15, 0.6),
  "grok-4.7": {
    ...perMillion(2, 0.5, 2, 6),
    long: perMillion(4, 1, 4, 12),
    long_above: 200_000,
  },
  "grok-4": perMillion(3, 0.75, 3, 15),
};

export const CONTEXT_WINDOWS: Record<string, number> = {
  "gpt-6.2-astra": 1_050_000,
  "gpt-6.2-sol": 1_050_000,
  "gpt-6.1-terra": 1_050_000,
  "gpt-6.1-sol": 500_000,
  "gpt-6-astra": 272_000,
  "gpt-6-sol": 272_000,
  "gpt-6-luna": 272_000,
  "gpt-5.6-sol": 272_000,
  "gpt-5.6-terra": 272_000,
  "gpt-5.6-luna": 272_000,
  "gpt-5.3-codex": 272_000,
  "gpt-5.4": 400_000,
  o3: 200_000,
  "claude-fable-5-2": 1_000_000,
  "claude-fable-5-1": 1_000_000,
  "claude-fable-5": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-4-8": 1_000_000,
  "claude-opus-4-7": 1_000_000,
  "claude-opus-4-6": 1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "claude-haiku-4-5": 200_000,
  "claude-sonnet-4-5": 200_000,
  "claude-opus-4-5": 200_000,
  "gemini-4-neon": 1_048_576,
  "gemini-4-hydrogen": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-4-argon": 1_048_576,
  "gemini-2.5-pro": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "deepseek-v4-pro": 1_048_576,
  "deepseek-v4.1-flash": 1_048_576,
  "deepseek-v4-flash": 1_048_576,
  "deepseek-chat": 128_000,
  "deepseek-reasoner": 128_000,
  "kimi-k3.1-pro": 1_048_576,
  "kimi-k3": 1_048_576,
  "kimi-k2.7-code": 262_144,
  "kimi-k2.6": 262_144,
  "qwen4-max": 1_000_000,
  "qwen3.8-max": 1_000_000,
  "qwen3.8-flash": 1_000_000,
  "glm-5.3": 1_048_576,
  "glm-5.3-flash": 1_048_576,
  "glm-5": 200_000,
  "glm-4.7": 200_000,
  "minimax-m3": 1_000_000,
  "minimax-m3.1-flash": 1_048_576,
  "mistral-large-4": 1_048_576,
  "gpt-oss-120b": 131_072,
  "grok-4.7": 500_000,
  "grok-4": 256_000,
};

export function baseModel(model: unknown): string {
  const name = String(model ?? "")
    .replace(/\s*\[[^\]]+\]\s*$/u, "")
    .split("@")[0];
  const slug = name.split("/").pop()!.split(":")[0];
  const low = slug.toLowerCase();
  if (low in PRICING) return low;
  for (const family of ["claude-", "gemini-", "deepseek-", "kimi-", "qwen", "glm-", "minimax-", "grok-"]) {
    const index = low.indexOf(family);
    if (index >= 0) return low.slice(index);
  }
  const matches = Object.keys(PRICING)
    .filter((key) => low.endsWith(`-${key}`))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? slug;
}

export function contextWindowFor(model: unknown): number | null {
  const bm = baseModel(model);
  return (
    CONTEXT_WINDOWS[bm] ??
    CONTEXT_WINDOWS[String(model ?? "")] ??
    CONTEXT_WINDOWS[bm.toLowerCase()] ??
    null
  );
}

export function computeCost(
  pricing: Pricing,
  inputTokens: number,
  cachedTokens: number,
  cacheWriteTokens: number,
  outputTokens: number,
): number {
  const rate =
    pricing.long && inputTokens > (pricing.long_above ?? LONG_CONTEXT_ABOVE)
      ? pricing.long
      : pricing;
  const plain = Math.max(inputTokens - cachedTokens - cacheWriteTokens, 0);
  return (
    plain * (rate.input ?? 0) +
    cachedTokens * (rate.cached_input ?? 0) +
    cacheWriteTokens * (rate.cache_write ?? rate.input ?? 0) +
    outputTokens * (rate.output ?? 0)
  );
}

export function pricingFor(
  model: string,
  override?: Pricing | null,
): Pricing | null {
  if (override) return override;
  return PRICING[baseModel(model)] ?? PRICING[model] ?? null;
}
