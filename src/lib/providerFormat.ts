import type { Provider } from "@/lib/ipc/types";

export type ProviderFormatFilter = "codex" | "claude_code";

export const PROVIDER_FORMAT_FILTERS: ReadonlyArray<{
  value: ProviderFormatFilter;
  label: string;
}> = [
  { value: "codex", label: "Codex" },
  { value: "claude_code", label: "Claude Code" },
];

export function providerMatchesFormat(
  provider: Provider,
  filter: ProviderFormatFilter,
): boolean {
  return provider.agentType === filter;
}

export function formatForProvider(provider: Provider | undefined): ProviderFormatFilter {
  return provider?.agentType === "claude_code" ? "claude_code" : "codex";
}
