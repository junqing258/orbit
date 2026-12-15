/** Shared types for the built-in Orbit agent kernel (modeled after FreeHand). */

export type ProviderFormat = "openai-responses" | "openai-chat" | "anthropic";

export const PROVIDER_FORMATS: ProviderFormat[] = [
  "openai-responses",
  "openai-chat",
  "anthropic",
];

export type TranscriptItem = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface RawToolCall {
  call_id: string;
  name: string;
  arguments: string;
  invalid?: string | null;
}

export interface RawUsage {
  input_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  output_tokens?: number;
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
  cost_usd?: number;
}

export interface NormalizedResponse {
  output: TranscriptItem[] | TranscriptItem;
  usage?: RawUsage;
  status: "completed" | "incomplete";
  incomplete_details?: Record<string, unknown> | null;
  refusal?: Record<string, unknown> | null;
  stop_reason?: string | null;
  model?: string | null;
  input_transformations?: unknown;
  /** Internal: round-trip latency of the successful call. */
  _latency_s?: number;
}

export interface Pricing {
  input: number;
  cached_input?: number;
  cache_write?: number;
  output: number;
  long?: Pricing;
  long_above?: number;
}

export interface CompactionConfig {
  enabled?: boolean;
  threshold_tokens?: number | null;
  reserve_tokens?: number;
  keep_recent_tokens?: number;
  model_overrides?: Record<string, Partial<CompactionConfig>>;
}

export interface ShellEnvironmentPolicy {
  inherit?: "all" | "core" | "none";
  ignore_default_excludes?: boolean;
  exclude?: string[];
  include_only?: string[];
  set?: Record<string, string | null>;
}

export interface TransportConfig {
  /** Explicit proxy URL; takes precedence over environment/system proxies. */
  proxy?: string | null;
  /** Comma-separated or array NO_PROXY style patterns. */
  noProxy?: string | string[] | null;
  /** Custom CA certificate PEM. */
  caCert?: string | null;
  /** Optional pre-detected system proxy URL. */
  systemProxy?: string | null;
}

export interface KernelConfig {
  model: string;
  api_base: string;
  provider: ProviderFormat;
  apiKey?: string | null;
  /** Header used to send apiKey. */
  authMode?: "bearer" | "x-api-key" | "none";
  /** Extra static headers. Sensitive values are resolved from CredentialStore by state. */
  headers?: Record<string, string>;
  /** Optional dynamic auth resolver (e.g. ChatGPT/Codex OAuth refresh). */
  resolveAuth?: (
    forceRefresh?: boolean,
  ) => Promise<{ apiKey: string; headers?: Record<string, string> } | null>;
  reasoning_effort?: string | null;
  reasoning_summary?: string | null;
  service_tier?: string | null;
  max_output_tokens?: number | null;
  parallel_tool_calls?: boolean;
  stream?: boolean;
  prompt_cache_key?: boolean;
  keep_reasoning_items?: boolean;
  send_reasoning?: "auto" | "on" | "off" | boolean;
  request_extra?: Record<string, unknown> | null;
  workdir?: string;
  context_window?: number | null;
  bash_timeout_s?: number;
  tool_output_max_chars?: number;
  status_line?: boolean;
  max_turns?: number | null;
  max_cost_usd?: number | null;
  pricing_per_token?: Pricing | null;
  compaction?: CompactionConfig;
  shell_environment_policy?: ShellEnvironmentPolicy | null;
  progress_updates?: boolean;
  stream_idle_timeout_ms?: number;
  request_max_retries?: number;
  stream_max_retries?: number;
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  request_timeout_ms?: number;
  transport?: TransportConfig;
  approvalPolicy?: string;
  sandboxMode?: string;
  writableRoots?: string[];
  envOverrides?: Record<string, string>;
  networkAccess?: boolean;
  /** Anthropic: explicit anthropic-version and beta headers. */
  anthropicVersion?: string;
  anthropicBeta?: string[];
  sessionId?: string;
  [key: string]: unknown;
}

export interface ProviderHost {
  cfg: KernelConfig;
  items: TranscriptItem[];
  prompt: string;
  tools: ToolSpec[];
  meta: { session_id: string; [key: string]: unknown };
  request_ends: number[];
  _no_stream_options?: boolean;
  signal?: AbortSignal;
  _check_cancel(): void;
  _on_stream(kind: string, data: Record<string, unknown>): void;
  sending(body: unknown, key: string, cachePoints?: number[]): void;
}

export interface DigestResult {
  items: TranscriptItem[];
  calls: RawToolCall[];
  text: string;
}

export interface ModelProvider {
  readonly name: ProviderFormat;
  readonly imagePart: string;
  user(parts: TranscriptItem[]): TranscriptItem;
  note(text: string): TranscriptItem;
  addNote(host: ProviderHost, text: string): void;
  toolResult(callId: string, output: string, isError?: boolean): TranscriptItem;
  digest(resp: NormalizedResponse, keepReasoning?: boolean): DigestResult;
  openCalls(items: TranscriptItem[]): string[];
  pairCalls(items: TranscriptItem[], text: string): number;
  stripImages(items: TranscriptItem[]): number;
  stripReasoning(items: TranscriptItem[]): number;
  send(host: ProviderHost, token: string | null, kind: string): Promise<NormalizedResponse>;
  tools?(specs: ToolSpec[]): unknown[];
}

export interface KernelCapabilities {
  supported: boolean;
  platform: string;
  reason: string | null;
  sandbox: {
    osIsolation: boolean;
    networkIsolation: boolean;
    detail: string;
  };
  bash: boolean;
  toolEngine: boolean;
}

export interface SessionMeta {
  turn: number;
  model_calls: number;
  input_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  cost_known: boolean;
  last_context_tokens: number;
  tool_calls: number;
  bash_calls: number;
  transcript_edits: number;
  transcript_sha: string;
  generation: number;
  generations: Record<
    string,
    {
      file: string;
      sha: string;
      createdAt: number;
      reason: string;
      items: number;
      format?: string;
    }
  >;
  turnBoundaries: Record<
    string,
    { generation: number; endIndex: number; taskId: string; completedAt: number }
  >;
  compaction_usage?: {
    count: number;
    prefix: string;
    request: string;
    tokens: number;
  } | null;
  status: string;
  finish_summary?: string | null;
  t0: number;
  session_id: string;
  version: string;
  [key: string]: unknown;
}

export interface SessionConfigSnapshot {
  providerFormat: ProviderFormat;
  model: string | null;
  reasoningEffort: string | null;
  cwd: string;
  approvalPolicy: string;
  sandboxMode: string;
  writableRoots: string[];
  developerInstructions: string | null;
  updatedAt: number;
}
