/** Retry classification and readable error messages, modeled after FreeHand's agent.py. */
import { TransportError } from "./transport";
import {
  HttpStatusError,
  StreamFailure,
  StreamInterrupted,
  StreamStalled,
} from "./providers/base";

export const RETRY_DELAY_MS = 200;
export const CONNECTION_RETRY_DELAY_MS = 5_000;
export const LOCAL_REFUSED_TRIES = 3;
export const USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";

export const NON_RETRYABLE_CODES = new Set([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
  "insufficient_quota",
  "quota_exceeded",
  "usage_limit_reached",
  "billing_hard_limit_reached",
  "invalid_api_key",
  "authentication_error",
  "permission_error",
  "invalid_request_error",
  "context_length_exceeded",
  "model_not_found",
  "content_policy_violation",
]);

const UNPAIRED =
  /`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/iu;

export function extractErrorCode(body: string): string | null {
  try {
    const data = JSON.parse(body) as unknown;
    const pick = (value: unknown): string | null => {
      if (!value || typeof value !== "object") return null;
      const record = value as Record<string, unknown>;
      for (const key of ["code", "type"]) {
        if (typeof record[key] === "string" && record[key]) return String(record[key]);
      }
      const err = record.error;
      if (err && typeof err === "object") return pick(err);
      if (Array.isArray(record.error) && record.error.length > 0) return pick(record.error[0]);
      return null;
    };
    return pick(data);
  } catch {
    const match = body.match(/"code"\s*:\s*"([^"]+)"/u) ?? body.match(/"type"\s*:\s*"([^"]+)"/u);
    return match ? match[1] : null;
  }
}

export function innermost(message: string): string {
  const start = message.indexOf("{");
  if (start >= 0) {
    let inner: unknown = null;
    try {
      inner = JSON.parse(message.slice(start));
    } catch {
      // Try JSONDecoder-like raw_decode by finding balanced json.
      const end = findBalancedJson(message, start);
      if (end > start) {
        try {
          inner = JSON.parse(message.slice(start, end));
        } catch {
          inner = null;
        }
      }
    }
    if (inner && typeof inner === "object") {
      const deeper = errorDetail(JSON.stringify(inner));
      if (deeper && deeper !== "no details" && !deeper.startsWith("{")) return deeper;
    }
  }
  return message.replace(/\s+/gu, " ").trim().slice(0, 400);
}

function findBalancedJson(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export function errorDetail(body: string): string {
  const text = (body || "").trim();
  let data: unknown = undefined;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (Array.isArray(data) && data.length > 0) data = data[0];
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    const inner = "error" in record ? record.error : record;
    if (typeof inner === "string") return innermost(inner);
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      const innerRecord = inner as Record<string, unknown>;
      for (const key of ["message", "detail", "error_description"]) {
        if (typeof innerRecord[key] === "string" && String(innerRecord[key]).trim()) {
          return innermost(String(innerRecord[key]));
        }
      }
    }
    if (typeof record.detail === "string") return innermost(record.detail);
  }
  const title = text.match(/<title>(.*?)<\/title>/isu);
  if (title) return title[1].trim().slice(0, 200);
  const stripped = text.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
  return stripped.slice(0, 400) || "no details";
}

export class ModelError extends Error {
  readonly status: number;
  readonly body: string;
  readonly code: string | null;
  retriedS = 0;
  constructor(status: number, body: string) {
    super(status ? `HTTP ${status}: ${body.slice(0, 2000)}` : body.slice(0, 2000));
    this.name = "ModelError";
    this.status = status;
    this.body = body;
    this.code = extractErrorCode(body);
  }

  rejectsTranscriptEdit(): boolean {
    if (this.status === 400) return true;
    if (this.status === 422) {
      const message = errorDetail(this.body);
      return (
        /\b(?:messages|input)(?:\[\d+\]|\.\d+)(?:\.content)?(?=\s|:|$)/iu.test(message) &&
        /\b(?:missing field|invalid type|unknown variant|unknown field)\b/iu.test(message)
      );
    }
    if (this.status !== 200 || !this.code || !["validation_error", "invalid_request_error"].includes(this.code)) {
      return false;
    }
    const message = errorDetail(this.body).toLowerCase();
    return message.includes("no tool call found for function call output") || UNPAIRED.test(message);
  }
}

export function isUnpairedError(body: string): boolean {
  return UNPAIRED.test(body);
}

export function imageInputError(body: string): boolean {
  return /input_image image_url normalization error|\binvalid_image(?:_[a-z]+)?\b|\binvalid image\b|\bimage data\b.*\b(?:invalid|valid image|decode)\b/iu.test(
    body,
  );
}

export function isOverflowError(error: { status?: number; body?: string; code?: string | null }): boolean {
  const body = String(error.body ?? "");
  if (/rate limit|too many requests|throttl/iu.test(body)) return false;
  return (
    error.status === 413 ||
    error.code === "context_length_exceeded" ||
    /context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|maximum context|prompt (?:is )?too long|input token count.*exceeds|maximum prompt length|exceeded model token limit|context window exceeds|reduce the length of the messages|exceeds the available context size|exceeded the model's context size/iu.test(
      body,
    )
  );
}

export function retryDelayMs(attempt: number): number {
  const jitter = 0.9 + Math.random() * 0.2;
  return RETRY_DELAY_MS * 2 ** Math.min(attempt, 32) * jitter;
}

export function connectionFailure(error: unknown): boolean {
  if (error instanceof TransportError) {
    return error.kind === "refused" || error.kind === "network" || error.kind === "dns";
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN";
}

export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TransportError) {
    return error.kind !== "tls";
  }
  return (
    error instanceof StreamInterrupted ||
    error instanceof StreamStalled ||
    error instanceof TypeError
  );
}

export function isTlsError(error: unknown): boolean {
  return error instanceof TransportError && error.kind === "tls";
}

export function refusedHere(error: unknown, apiBase: unknown): boolean {
  const kind = error instanceof TransportError ? error.kind : null;
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  const refused =
    kind === "refused" ||
    message.includes("connection refused") ||
    message.includes("econnrefused");
  if (!refused) return false;
  let host = "";
  try {
    host = (new URL(String(apiBase ?? "")).hostname || "").toLowerCase();
  } catch {
    host = "";
  }
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || host.startsWith("127.");
}

export function connectionProblem(error: unknown): string {
  if (error instanceof StreamInterrupted) {
    return "the connection was cut before the reply was finished";
  }
  if (error instanceof StreamStalled) {
    return `the service did not answer in time (${error.message})`;
  }
  if (error instanceof TransportError) {
    if (error.kind === "refused") return "the connection was refused (is the service running at that address?)";
    if (error.kind === "dns") return "the service's address could not be found (DNS); check the network or api_base";
    if (error.kind === "timeout") return "the service did not answer in time";
    if (error.kind === "tls") return `TLS verification failed (${error.message})`;
    return `could not reach the service: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function failureText(
  exc: ModelError,
  cfg: { api_base?: string; model?: string; authMode?: string },
): string {
  let hostName = "the service";
  try {
    hostName = new URL(String(cfg.api_base ?? "")).hostname || hostName;
  } catch {
    // Keep default.
  }
  let detail = exc.status ? errorDetail(exc.body) : exc.body;
  if (!/[.!?]$/u.test(detail) && !/https?:\/\/\S+$/u.test(detail)) detail += ".";
  const retried = exc.retriedS > 0 ? `, still after retrying for ${exc.retriedS.toFixed(0)}s` : "";
  const status = exc.status;
  if (status === 0) return `No answer from ${hostName}${retried}: ${detail}`;
  if (status === 401) {
    if (hostName === "chatgpt.com" || hostName === "chat.openai.com") {
      return `${hostName} did not accept the ChatGPT OAuth token (HTTP 401): ${detail} Re-authenticate in Codex CLI or CC Switch.`;
    }
    return `${hostName} did not accept the API key (HTTP 401): ${detail} Check the key in the provider settings.`;
  }
  if (status === 402 || exc.code === "insufficient_quota") {
    return `${hostName} says the account has no credit or quota left (HTTP ${status}): ${detail}`;
  }
  if (status === 403) return `${hostName} refused the request (HTTP 403): ${detail}`;
  if (status === 404) {
    return `${hostName} does not know the model ${cfg.model ?? ""} or the address (HTTP 404): ${detail} Check the provider and model settings.`;
  }
  if (status === 413) return `The request is too large for ${hostName} (HTTP 413): ${detail}`;
  if (status === 429) return `${hostName} is limiting requests from this account (HTTP 429)${retried}: ${detail}`;
  if (status >= 500) return `${hostName} is failing (HTTP ${status})${retried}: ${detail}`;
  if (status === 200) return `${hostName} sent a reply that could not be read${retried}: ${detail}`;
  return `${hostName} answered HTTP ${status}: ${detail}`;
}

export function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof HttpStatusError) return new ModelError(error.status, error.body);
  if (error instanceof StreamFailure) {
    return new ModelError(error.code === USAGE_LIMIT_CODE ? 429 : 200, error.body);
  }
  if (error instanceof TransportError) return new ModelError(0, connectionProblem(error));
  if (error instanceof StreamInterrupted || error instanceof StreamStalled) {
    return new ModelError(0, connectionProblem(error));
  }
  return new ModelError(0, error instanceof Error ? error.message : String(error));
}
