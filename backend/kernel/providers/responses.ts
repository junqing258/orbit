import type {
  DigestResult,
  KernelConfig,
  ModelProvider,
  NormalizedResponse,
  ProviderHost,
  RawToolCall,
  ToolSpec,
  TranscriptItem,
} from "../types";
import {
  checkJsonReply,
  IMAGE_REMOVED,
  postJson,
  readResponsesStream,
  textOf,
} from "./base";
import { isChatGptCodexBaseUrl } from "../../providers/codex-oauth";
import { sanitizeRequestExtra } from "./request-extra";

const UNSENT_ID = new Set(["message", "reasoning", "function_call"]);
const PROTECTED = new Set([
  "model",
  "instructions",
  "input",
  "tools",
  "stream",
  "store",
  "include",
  "reasoning",
  "prompt_cache_key",
  "max_output_tokens",
  "parallel_tool_calls",
]);

function sessionUuid(value: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    return value;
  }
  // Deterministic UUID-shaped value derived from the session id.
  const hex = Array.from(new TextEncoder().encode(value))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .padEnd(32, "0")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class ResponsesProvider implements ModelProvider {
  readonly name = "openai-responses" as const;
  readonly imagePart = "an input_image part";

  user(parts: TranscriptItem[]): TranscriptItem {
    return { type: "message", role: "user", content: parts };
  }

  note(text: string): TranscriptItem {
    return {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text }],
    };
  }

  addNote(host: ProviderHost, text: string): void {
    host.items.push(this.note(text));
  }

  pairCalls(items: TranscriptItem[], text: string): number {
    const have = new Set(
      items
        .filter((item) => item.type === "function_call_output")
        .map((item) => String(item.call_id ?? "")),
    );
    const out: TranscriptItem[] = [];
    const pending: string[] = [];
    let added = 0;
    for (const item of [...items, {}]) {
      if (pending.length > 0 && !["function_call", "function_call_output"].includes(String(item.type))) {
        for (const callId of pending) {
          out.push({ type: "function_call_output", call_id: callId, output: text });
          added += 1;
        }
        pending.length = 0;
      }
      if (Object.keys(item).length > 0) out.push(item);
      if (item.type === "function_call" && typeof item.call_id === "string" && !have.has(item.call_id)) {
        pending.push(item.call_id);
      }
    }
    items.splice(0, items.length, ...out);
    return added;
  }

  toolResult(callId: string, output: string, _isError?: boolean): TranscriptItem {
    return { type: "function_call_output", call_id: callId, output };
  }

  digest(resp: NormalizedResponse, keepReasoning = true): DigestResult {
    const kept: TranscriptItem[] = [];
    let text = "";
    const output = Array.isArray(resp.output) ? resp.output : [];
    for (const item of output) {
      const type = item.type;
      if (type === "reasoning") {
        if (keepReasoning && item.encrypted_content) {
          const copy: TranscriptItem = {};
          for (const key of ["type", "id", "summary", "encrypted_content", "content"]) {
            if (key in item) copy[key] = item[key];
          }
          kept.push(copy);
        }
      } else if (type === "message" && item.role === "user") {
        kept.push(item);
      } else if (type === "message") {
        kept.push({
          type: "message",
          role: typeof item.role === "string" ? item.role : "assistant",
          id: item.id,
          content: item.content ?? [],
        });
        text += textOf(item.content);
      } else if (type === "function_call") {
        const copy: TranscriptItem = {};
        for (const key of ["type", "id", "call_id", "name", "arguments"]) {
          if (key in item) copy[key] = item[key];
        }
        kept.push(copy);
      } else {
        kept.push(item);
      }
    }
    const calls: RawToolCall[] = [];
    for (const item of output) {
      if (item.type !== "function_call") continue;
      calls.push({
        call_id: String(item.call_id ?? ""),
        name: String(item.name ?? ""),
        arguments: typeof item.arguments === "string" ? item.arguments : "{}",
      });
    }
    return { items: kept, calls, text };
  }

  openCalls(items: TranscriptItem[]): string[] {
    const answered = new Set(
      items
        .filter((item) => item.type === "function_call_output")
        .map((item) => String(item.call_id ?? "")),
    );
    return items
      .filter(
        (item) =>
          item.type === "function_call" &&
          typeof item.call_id === "string" &&
          !answered.has(item.call_id),
      )
      .map((item) => String(item.call_id));
  }

  stripImages(items: TranscriptItem[]): number {
    let removed = 0;
    for (const item of items) {
      if (!Array.isArray(item.content)) continue;
      const kept: unknown[] = [];
      for (const part of item.content) {
        if (part && typeof part === "object" && (part as Record<string, unknown>).type === "input_image") {
          removed += 1;
          kept.push({ type: "input_text", text: IMAGE_REMOVED });
        } else {
          kept.push(part);
        }
      }
      item.content = kept;
    }
    return removed;
  }

  stripReasoning(items: TranscriptItem[]): number {
    const before = items.length;
    const kept = items.filter((item) => item.type !== "reasoning");
    items.splice(0, items.length, ...kept);
    return before - kept.length;
  }

  tools(specs: ToolSpec[]): unknown[] {
    return specs.map((spec) => ({
      type: "function",
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    }));
  }

  static sendable(items: TranscriptItem[]): TranscriptItem[] {
    return items.filter(
      (item) => !(item.type === "reasoning" && !item.encrypted_content),
    );
  }

  body(host: ProviderHost): Record<string, unknown> {
    const cfg: KernelConfig = host.cfg;
    const items = ResponsesProvider.sendable(host.items).map((item) => {
      if (UNSENT_ID.has(String(item.type)) && "id" in item) {
        const copy = { ...item };
        delete copy.id;
        return copy;
      }
      return item;
    });
    const effort = (cfg.reasoning_effort as string | null | undefined) ?? "medium";
    const chatgptCodex = isChatGptCodexBaseUrl(cfg.api_base);
    const body: Record<string, unknown> = {
      model: cfg.model,
      instructions: host.prompt || (chatgptCodex ? "You are a helpful assistant." : host.prompt),
      input: items,
      tools: this.tools(host.tools),
      parallel_tool_calls: cfg.parallel_tool_calls !== false,
      reasoning: { effort },
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: chatgptCodex ? true : cfg.stream !== false,
    };
    if (cfg.service_tier !== undefined && cfg.service_tier !== null) {
      body.service_tier = cfg.service_tier;
    }
    if (cfg.reasoning_summary) {
      (body.reasoning as Record<string, unknown>).summary = cfg.reasoning_summary;
    }
    if (cfg.prompt_cache_key !== false) {
      body.prompt_cache_key = host.meta.session_id;
    }
    if (cfg.max_output_tokens) {
      body.max_output_tokens = cfg.max_output_tokens;
    }
    const extra = sanitizeRequestExtra(cfg.request_extra, PROTECTED);
    return { ...body, ...extra };
  }

  async send(
    host: ProviderHost,
    token: string | null,
    _kind: string,
  ): Promise<NormalizedResponse> {
    const cfg = host.cfg;
    const body = this.body(host);
    const headers: Record<string, string> = {};
    if (cfg.prompt_cache_key !== false) {
      headers.session_id = sessionUuid(host.meta.session_id);
    }
    const url = `${cfg.api_base.replace(/\/+$/u, "")}/responses`;
    const stream = isChatGptCodexBaseUrl(cfg.api_base) ? true : cfg.stream !== false;
    const out = await postJson({
      host,
      url,
      headers,
      body,
      key: "input",
      token,
      stream,
      streamReader: async (lines) =>
        readResponsesStream(lines, (kind, data) => host._on_stream(kind, data)),
    });
    return checkJsonReply(
      out,
      (value) =>
        (value.status === "completed" || value.status === "incomplete") &&
        (value.output === undefined || Array.isArray(value.output)),
    ) as unknown as NormalizedResponse;
  }
}

export const responsesInternals = { sessionUuid };
