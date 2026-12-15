import crypto from "node:crypto";

import type {
  DigestResult,
  ModelProvider,
  NormalizedResponse,
  ProviderHost,
  RawToolCall,
  RawUsage,
  ToolSpec,
  TranscriptItem,
} from "../types";
import {
  checkJsonReply,
  dataUrl,
  IMAGE_REMOVED,
  postJson,
  StreamFailure,
  StreamInterrupted,
  textOf,
  type SseLine,
} from "./base";
import { sanitizeRequestExtra } from "./request-extra";

const INTERLEAVED_HOSTS = [
  "deepseek.com",
  "moonshot.ai",
  "moonshot.cn",
  "kimi.ai",
  "kimi.com",
  "bigmodel.cn",
  "z.ai",
  "minimax.io",
  "minimax.cn",
  "minimaxi.com",
  "aliyuncs.com",
  "qwencloud.com",
];
const INTERLEAVED_RE =
  /^(?:deepseek-(?:reasoner|r\d|v3\.2|v[4-9]|flash)|kimi-k[2-9]|glm-(?:4\.[5-9]|[5-9])|minimax-m[2-9]|qwen[3-9]|qwq)/iu;
const MISTRAL_MODELS = ["mistral", "codestral", "devstral", "ministral", "pixtral"];
const PROTECTED = new Set([
  "model",
  "messages",
  "tools",
  "stream",
  "stream_options",
  "parallel_tool_calls",
  "max_tokens",
  "max_completion_tokens",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "enable_thinking",
]);

function chatTarget(apiBase: string, model: string): { host: string; raw: string; slug: string } {
  let host = "";
  try {
    host = (new URL(apiBase).hostname || "").toLowerCase();
  } catch {
    host = "";
  }
  const raw = model.toLowerCase();
  const slug = raw.split("/").pop()!.split("@")[0];
  return { host, raw, slug };
}

function chatSendsReasoning(
  setting: unknown,
  host: string,
  slug: string,
  items: TranscriptItem[],
): { send: boolean; fillEmpty: boolean } {
  const interleaved =
    INTERLEAVED_HOSTS.some((h) => host.endsWith(h)) ||
    INTERLEAVED_RE.test(slug) ||
    items.some((item) => Boolean(item.reasoning_details));
  const fillEmpty =
    ["deepseek.com", "moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com", "bigmodel.cn", "z.ai"].some(
      (h) => host.endsWith(h),
    ) ||
    /^(?:deepseek-(?:reasoner|r\d|v[4-9])|kimi-k[2-9]|glm-)/u.test(slug);
  if (setting === true || setting === "on" || setting === "true" || setting === "always") {
    return { send: true, fillEmpty };
  }
  if (setting === false || setting === "off" || setting === "false" || setting === "never") {
    return { send: false, fillEmpty: false };
  }
  return { send: interleaved || host.includes("openrouter.ai"), fillEmpty };
}

function chatEffort(effort: unknown, host: string, slug: string): Record<string, unknown> {
  if (!effort) return {};
  const eff = String(effort);
  const off = eff === "none" || eff === "off";
  if (host.includes("openrouter.ai")) {
    return { reasoning: { effort: off ? "none" : eff } };
  }
  if (host.endsWith(".mistral.ai") && slug.startsWith("deepseek-v4")) {
    return { reasoning_effort: off ? "none" : eff };
  }
  if (host.endsWith("deepseek.com") || slug.startsWith("deepseek-reasoner") || slug.startsWith("deepseek-v3.2") || slug.startsWith("deepseek-v4")) {
    if (off) return { thinking: { type: "disabled" } };
    const out: Record<string, unknown> = { thinking: { type: "enabled" } };
    if (slug.startsWith("deepseek-v4") || slug.startsWith("deepseek-flash")) {
      out.reasoning_effort = eff;
    }
    return out;
  }
  if (["moonshot.ai", "moonshot.cn", "kimi.ai", "kimi.com"].some((h) => host.endsWith(h)) || slug.startsWith("kimi-k2") || slug.startsWith("kimi-k3")) {
    if (slug.startsWith("kimi-k3")) return off ? {} : { reasoning_effort: eff };
    if (slug.startsWith("kimi-k2.7")) return { thinking: { type: "enabled" } };
    if (slug.startsWith("kimi-k2.5") || slug.startsWith("kimi-k2.6")) {
      return { thinking: { type: off ? "disabled" : "enabled" } };
    }
    return {};
  }
  if (["bigmodel.cn", "z.ai"].some((h) => host.endsWith(h)) || ["glm-4.5", "glm-4.6", "glm-4.7", "glm-5"].some((s) => slug.startsWith(s))) {
    if (/^glm-(?:5\.[3-9]|[6-9])/u.test(slug)) {
      return off ? { thinking: { type: "enabled" } } : { thinking: { type: "enabled" }, reasoning_effort: eff };
    }
    if (slug.startsWith("glm-5.2") && !off) {
      return { thinking: { type: "enabled" }, reasoning_effort: eff };
    }
    return { thinking: { type: off ? "disabled" : "enabled" } };
  }
  if (slug === "minimax-m4" && ["api.minimax.io", "api.minimax.cn", "api.minimaxi.com"].includes(host)) {
    return ["low", "medium", "high", "xhigh", "max"].includes(eff) ? { reasoning_effort: eff } : {};
  }
  if (["minimax.io", "minimax.cn", "minimaxi.com"].some((h) => host.endsWith(h)) || slug.startsWith("minimax-m2") || slug.startsWith("minimax-m3")) {
    if (slug.startsWith("minimax-m3.1")) return off ? {} : { reasoning_effort: eff };
    if (slug.startsWith("minimax-m3")) return { thinking: { type: off ? "disabled" : "adaptive" } };
    return {};
  }
  if (["aliyuncs.com", "qwencloud.com"].some((h) => host.endsWith(h))) {
    if (off) return { enable_thinking: false };
    const out: Record<string, unknown> = { enable_thinking: true };
    if (slug.startsWith("qwen3.8") || slug.startsWith("qwen4")) out.reasoning_effort = eff;
    return out;
  }
  if (host.endsWith("mistral.ai") || ["mistral-large-4", "mistral-medium-26", "mistral-medium-3"].some((s) => slug.startsWith(s))) {
    if (slug.startsWith("mistral-large-4")) return off ? {} : { reasoning_effort: eff };
    if (slug.startsWith("mistral-medium-26") || slug.startsWith("mistral-medium-3")) {
      return { reasoning_effort: off ? "none" : eff };
    }
    return {};
  }
  if (host.endsWith("groq.com") && (slug.startsWith("gpt-oss") || slug.startsWith("qwen3"))) {
    if (off) return slug.startsWith("qwen3") ? { reasoning_effort: "none" } : {};
    return { reasoning_effort: eff };
  }
  if (
    host.includes("generativelanguage.googleapis.com") ||
    ["gemini-2.5", "gemini-3", "gemini-4", "o1", "o3", "o4", "gpt-5", "gpt-6", "grok-3-mini", "grok-4", "qwen3", "qwen4"].some(
      (s) => slug.startsWith(s),
    )
  ) {
    if (off && host.includes("generativelanguage.googleapis.com")) return {};
    return { reasoning_effort: eff };
  }
  return {};
}

function mistralId(raw: unknown, mapping: Record<string, string>): string {
  const s = String(raw ?? "");
  if (s in mapping) return mapping[s];
  const clean = s.replace(/[^a-zA-Z0-9]/gu, "");
  const digest = crypto.createHash("sha256").update(s).digest("hex");
  let cand = (clean.length >= 9 ? clean.slice(0, 9) : (clean + digest).slice(0, 9)) || "call00001";
  const used = new Set(Object.values(mapping));
  while (used.has(cand)) {
    cand = crypto.createHash("sha256").update(`${cand}x`).digest("hex").slice(0, 9);
  }
  mapping[s] = cand;
  return cand;
}

function mergeStreamList(acc: TranscriptItem[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return;
  for (const item of incoming) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const idx = record.index;
    if (
      typeof idx === "number" &&
      idx >= 0 &&
      idx < acc.length &&
      acc[idx].type === record.type
    ) {
      const cur = acc[idx];
      for (const [key, value] of Object.entries(record)) {
        if (["text", "summary", "data", "signature"].includes(key) && typeof value === "string") {
          cur[key] = `${String(cur[key] ?? "")}${value}`;
        } else if (value !== null && value !== undefined) {
          cur[key] = value;
        }
      }
    } else {
      acc.push({ ...record });
    }
  }
}

function markAnthropicCache(messages: TranscriptItem[]): TranscriptItem[] {
  const out = messages.map((m) => ({ ...m }));
  const targets = [0, ...(out.length > 1 ? [out.length - 1] : [])];
  for (const idx of targets) {
    const content = out[idx].content;
    if (typeof content === "string" && content.length > 0) {
      out[idx] = {
        ...out[idx],
        content: [{ type: "text", text: content, cache_control: { type: "ephemeral" } }],
      };
    } else if (Array.isArray(content) && content.length > 0) {
      const last = content[content.length - 1];
      if (last && typeof last === "object" && !("cache_control" in (last as Record<string, unknown>))) {
        const blocks = [...content];
        blocks[blocks.length - 1] = {
          ...(last as Record<string, unknown>),
          cache_control: { type: "ephemeral" },
        };
        out[idx] = { ...out[idx], content: blocks };
      }
    }
  }
  return out;
}

function plainContent(content: unknown): string {
  if (typeof content === "string") return content;
  return textOf(content);
}

function normalizeParts(items: TranscriptItem[]): TranscriptItem[] {
  const part = (block: unknown): unknown => {
    if (!block || typeof block !== "object") return block;
    const record = block as Record<string, unknown>;
    const kind = record.type;
    const cache = "cache_control" in record ? { cache_control: record.cache_control } : {};
    if ((kind === "input_text" || kind === "output_text") && typeof record.text === "string") {
      return { type: "text", text: record.text, ...cache };
    }
    if (!["image_url", "input_image", "image"].includes(String(kind))) return block;
    let raw: unknown = record.image_url;
    if (
      kind === "image_url" &&
      raw &&
      typeof raw === "object" &&
      typeof (raw as Record<string, unknown>).url === "string" &&
      (raw as Record<string, unknown>).url
    ) {
      return block;
    }
    let detail = record.detail;
    if (kind === "image" && record.source && typeof record.source === "object") {
      const source = record.source as Record<string, unknown>;
      if (source.type === "url" && typeof source.url === "string") raw = source.url;
      else if (typeof source.media_type === "string" && typeof source.data === "string") {
        raw = `data:${source.media_type};base64,${source.data}`;
      }
    }
    while (raw && typeof raw === "object") {
      const nested = raw as Record<string, unknown>;
      detail = nested.detail ?? detail;
      if (typeof nested.url === "string" && nested.url) {
        raw = nested.url;
        break;
      }
      raw = nested.image_url;
    }
    if (typeof raw === "string" && raw) {
      const url: Record<string, unknown> = { url: raw };
      if (detail === "auto" || detail === "low" || detail === "high") url.detail = detail;
      return { type: "image_url", image_url: url, ...cache };
    }
    return {
      type: "text",
      text: "[harness] image not sent: missing or invalid image URL or source.",
      ...cache,
    };
  };
  return items.map((m) =>
    Array.isArray(m.content)
      ? { ...m, content: m.content.map(part) }
      : m,
  );
}

export class ChatProvider implements ModelProvider {
  readonly name = "openai-chat" as const;
  readonly imagePart = "an image_url part";

  user(parts: TranscriptItem[]): TranscriptItem {
    if (parts.every((p) => p.type === "input_text")) {
      return {
        role: "user",
        content: parts.map((p) => String(p.text ?? "")).join(""),
      };
    }
    const content: TranscriptItem[] = [];
    for (const p of parts) {
      if (p.type === "input_image") {
        content.push({ type: "image_url", image_url: { url: p.image_url } });
      } else {
        content.push({ type: "text", text: p.text ?? "" });
      }
    }
    return { role: "user", content };
  }

  note(text: string): TranscriptItem {
    return { role: "user", content: text };
  }

  addNote(host: ProviderHost, text: string): void {
    host.items.push(this.note(text));
  }

  toolResult(callId: string, output: string, _isError?: boolean): TranscriptItem {
    return { role: "tool", tool_call_id: callId, content: output };
  }

  pairCalls(items: TranscriptItem[], text: string): number {
    const missing = new Set(this.openCalls(items));
    let added = 0;
    let i = 0;
    while (i < items.length) {
      const item = items[i];
      const toolCalls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
      const ids =
        item.role === "assistant"
          ? toolCalls.map((c) => String(((c as Record<string, unknown>).id) ?? ""))
          : [];
      const fresh = ids
        .filter((id) => missing.has(id))
        .map((id) => ({ role: "tool", tool_call_id: id, content: text }));
      items.splice(i + 1, 0, ...fresh);
      added += fresh.length;
      i += 1 + fresh.length;
    }
    return added;
  }

  digest(resp: NormalizedResponse, keepReasoning = true): DigestResult {
    const output = (resp.output ?? {}) as TranscriptItem;
    const msg: TranscriptItem = { ...output };
    if (!keepReasoning) {
      delete msg.reasoning_content;
      delete msg.reasoning;
      delete msg.reasoning_details;
    }
    const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const calls: RawToolCall[] = rawCalls.map((call) => {
      const c = call as Record<string, unknown>;
      const fn = (c.function as Record<string, unknown> | undefined) ?? {};
      return {
        call_id: String(c.id ?? ""),
        name: String(fn.name ?? ""),
        arguments: typeof fn.arguments === "string" ? fn.arguments : "{}",
      };
    });
    return { items: [msg], calls, text: textOf(msg.content) };
  }

  openCalls(items: TranscriptItem[]): string[] {
    const answered = new Set(
      items.filter((i) => i.role === "tool").map((i) => String(i.tool_call_id ?? "")),
    );
    const out: string[] = [];
    for (const item of items) {
      if (item.role !== "assistant") continue;
      for (const call of (Array.isArray(item.tool_calls) ? item.tool_calls : []) as TranscriptItem[]) {
        const id = String(call.id ?? "");
        if (!answered.has(id)) out.push(id);
      }
    }
    return out;
  }

  stripImages(items: TranscriptItem[]): number {
    let removed = 0;
    for (const item of items) {
      if (!Array.isArray(item.content)) continue;
      const next: unknown[] = [];
      for (const part of item.content) {
        if (
          part &&
          typeof part === "object" &&
          ["image_url", "input_image", "image"].includes(String((part as Record<string, unknown>).type))
        ) {
          removed += 1;
          next.push({ type: "text", text: IMAGE_REMOVED });
        } else {
          next.push(part);
        }
      }
      item.content = next;
    }
    return removed;
  }

  stripReasoning(items: TranscriptItem[]): number {
    let removed = 0;
    for (const item of items) {
      for (const key of ["reasoning_content", "reasoning", "reasoning_details"]) {
        if (key in item) {
          delete item[key];
          removed += 1;
        }
      }
    }
    return removed;
  }

  tools(specs: ToolSpec[]): unknown[] {
    return specs.map((spec) => ({
      type: "function",
      function: {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
      },
    }));
  }

  body(host: ProviderHost): Record<string, unknown> {
    const cfg = host.cfg;
    const { host: hostName, raw, slug } = chatTarget(cfg.api_base, cfg.model);
    const { send: sendReasoning, fillEmpty } = chatSendsReasoning(
      cfg.send_reasoning ?? "auto",
      hostName,
      slug,
      host.items,
    );
    const mistral = hostName.endsWith("mistral.ai") || MISTRAL_MODELS.some((m) => slug.startsWith(m));
    const idMap: Record<string, string> = {};
    const mapId = (rawId: unknown): string => mistralId(rawId, idMap);
    const messages: TranscriptItem[] = [{ role: "system", content: host.prompt }];
    for (const item of normalizeParts(host.items)) {
      const role = item.role;
      if (role === "assistant") {
        const m: TranscriptItem = sendReasoning
          ? { ...item }
          : Object.fromEntries(
              Object.entries(item).filter(
                ([key]) => !["reasoning_content", "reasoning", "reasoning_details"].includes(key),
              ),
            );
        const hasReasoning = Boolean(
          m.reasoning_content || m.reasoning || m.reasoning_details,
        );
        if (!m.content && !m.tool_calls && !(sendReasoning && hasReasoning)) continue;
        if (m.content === null || m.content === undefined) m.content = "";
        if (sendReasoning && fillEmpty && m.tool_calls && !("reasoning_content" in m)) {
          m.reasoning_content = String(m.reasoning ?? "");
        }
        if (mistral && Array.isArray(m.tool_calls)) {
          m.tool_calls = (m.tool_calls as TranscriptItem[]).map((tc) => ({
            ...tc,
            id: mapId(tc.id),
          }));
        }
        messages.push(m);
      } else if (role === "tool" && mistral) {
        messages.push({ ...item, tool_call_id: mapId(item.tool_call_id) });
      } else {
        if (
          mistral &&
          role === "user" &&
          messages.length > 0 &&
          messages[messages.length - 1].role === "tool"
        ) {
          messages.push({ role: "assistant", content: "Done." });
        }
        messages.push(
          role === "tool" && item.content !== undefined
            ? { ...item, content: plainContent(item.content) }
            : item,
        );
      }
    }
    const finalMessages =
      hostName.includes("openrouter.ai") && (raw.includes("anthropic/") || slug.startsWith("claude-"))
        ? markAnthropicCache(messages)
        : messages;
    const stream = cfg.stream !== false;
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: finalMessages,
      tools: this.tools(host.tools),
      stream,
    };
    if (stream && !host._no_stream_options) {
      body.stream_options = { include_usage: true };
    }
    if (cfg.max_output_tokens) {
      const key =
        slug.startsWith("o1") || slug.startsWith("o3") || slug.startsWith("o4") || slug.startsWith("gpt-5") || slug.startsWith("gpt-6")
          ? "max_completion_tokens"
          : "max_tokens";
      body[key] = cfg.max_output_tokens;
    }
    Object.assign(body, chatEffort(cfg.reasoning_effort, hostName, slug));
    const extra = sanitizeRequestExtra(cfg.request_extra, PROTECTED);
    return { ...body, ...extra };
  }

  async send(
    host: ProviderHost,
    token: string | null,
    _kind: string,
  ): Promise<NormalizedResponse> {
    const cfg = host.cfg;
    if (!cfg.api_base) {
      throw new StreamFailure(
        "invalid_request_error",
        JSON.stringify({ error: { message: "openai-chat needs api_base, e.g. https://openrouter.ai/api/v1" } }),
      );
    }
    const url = `${cfg.api_base.replace(/\/+$/u, "")}/chat/completions`;
    const headers: Record<string, string> = {};
    try {
      const hostName = new URL(cfg.api_base).hostname.toLowerCase();
      if (hostName.includes("openrouter.ai")) {
        headers["x-session-id"] = host.meta.session_id;
      }
    } catch {
      // Ignore invalid URL; request will fail with a clearer error.
    }
    let body = this.body(host);
    const run = async (payload: Record<string, unknown>) =>
      postJson({
        host,
        url,
        headers,
        body: payload,
        key: "messages",
        token,
        stream: cfg.stream !== false,
        streamReader: async (lines) => this.readStream(lines, host),
      });
    let out: unknown;
    try {
      out = await run(body);
    } catch (error) {
      const statusError = error as { status?: number; body?: string };
      if (
        statusError.status === 400 &&
        typeof statusError.body === "string" &&
        statusError.body.includes("stream_options") &&
        body.stream_options
      ) {
        host._no_stream_options = true;
        body = this.body(host);
        out = await run(body);
      } else {
        throw error;
      }
    }
    if (out && typeof out === "object" && "output" in out && "usage" in out) {
      return out as NormalizedResponse;
    }
    const checked = checkJsonReply(
      out,
      (d) =>
        Array.isArray(d.choices) &&
        Boolean(d.choices.length) &&
        Boolean((d.choices[0] as Record<string, unknown>).message) &&
        (d.choices[0] as Record<string, unknown>).finish_reason !== undefined &&
        (d.choices[0] as Record<string, unknown>).finish_reason !== null,
    );
    return this.fromJson(checked);
  }

  fromJson(data: Record<string, unknown>): NormalizedResponse {
    const choices = (data.choices as Record<string, unknown>[]) ?? [{}];
    const choice = choices[0] ?? {};
    const msg = (choice.message as Record<string, unknown>) ?? {};
    const out: TranscriptItem = { role: "assistant", content: msg.content ?? "" };
    if (msg.tool_calls) out.tool_calls = msg.tool_calls;
    if (msg.reasoning_content || msg.reasoning) {
      out.reasoning_content = msg.reasoning_content || msg.reasoning;
    }
    if (msg.reasoning_details) out.reasoning_details = msg.reasoning_details;
    const finish = choice.finish_reason;
    return {
      output: out,
      usage: ChatProvider.usage((data.usage as Record<string, unknown>) ?? {}),
      model: typeof data.model === "string" ? data.model : null,
      status: finish === "length" ? "incomplete" : "completed",
      refusal:
        msg.refusal || finish === "content_filter" ? { type: "refusal" } : null,
      incomplete_details: finish === "length" ? { reason: "length" } : null,
    };
  }

  static usage(u: Record<string, unknown>): RawUsage {
    const details = (u.prompt_tokens_details as Record<string, unknown>) ?? {};
    const cached = Number(details.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0);
    const written = Number(details.cache_write_tokens ?? 0);
    const completionDetails = (u.completion_tokens_details as Record<string, unknown>) ?? {};
    const out: RawUsage = {
      input_tokens: Number(u.prompt_tokens ?? 0),
      input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
      output_tokens: Number(u.completion_tokens ?? 0),
      output_tokens_details: {
        reasoning_tokens: Number(completionDetails.reasoning_tokens ?? 0),
      },
    };
    if (typeof u.cost === "number") out.cost_usd = u.cost;
    return out;
  }

  async readStream(lines: AsyncIterable<SseLine>, host: ProviderHost): Promise<NormalizedResponse> {
    let content = "";
    let reasoning = "";
    let model: string | null = null;
    let finish: string | null = null;
    const reasoningDetails: TranscriptItem[] = [];
    const calls = new Map<number, TranscriptItem>();
    let usage: Record<string, unknown> = {};
    let done = false;
    let startedReasoning = false;
    let refused = false;
    for await (const { data } of lines) {
      if (data.trim() === "[DONE]") {
        done = true;
        break;
      }
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (chunk.error) {
        const errorObject =
          typeof chunk.error === "object" && chunk.error !== null
            ? (chunk.error as Record<string, unknown>)
            : { message: String(chunk.error) };
        throw new StreamFailure(
          typeof errorObject.code === "string"
            ? errorObject.code
            : typeof errorObject.type === "string"
              ? errorObject.type
              : null,
          JSON.stringify({ error: errorObject }),
        );
      }
      model = typeof chunk.model === "string" ? chunk.model : model;
      if (chunk.usage && typeof chunk.usage === "object") {
        usage = chunk.usage as Record<string, unknown>;
      }
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const rawChoice of choices) {
        const choice = rawChoice as Record<string, unknown>;
        const delta = (choice.delta as Record<string, unknown>) ?? {};
        refused = refused || Boolean(delta.refusal);
        if (delta.reasoning_details) {
          mergeStreamList(reasoningDetails, delta.reasoning_details);
        }
        const reasoningPiece = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoningPiece === "string" && reasoningPiece) {
          if (!startedReasoning) {
            startedReasoning = true;
            host._on_stream("response.reasoning_summary_part.added", {});
          }
          reasoning += reasoningPiece;
          host._on_stream("response.reasoning_summary_text.delta", { delta: reasoningPiece });
        }
        if (typeof delta.content === "string" && delta.content) {
          content += delta.content;
          host._on_stream("response.output_text.delta", { delta: delta.content });
        }
        const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
        for (const rawTc of toolCalls) {
          const tc = rawTc as Record<string, unknown>;
          const index = Number(tc.index ?? calls.size);
          let slot = calls.get(index);
          if (!slot) {
            slot = { id: null, type: "function", function: { name: "", arguments: "" } };
            calls.set(index, slot);
          }
          if (typeof tc.id === "string") slot.id = tc.id;
          const fn = (tc.function as Record<string, unknown>) ?? {};
          const slotFn = slot.function as Record<string, unknown>;
          slotFn.name = `${String(slotFn.name ?? "")}${String(fn.name ?? "")}`;
          slotFn.arguments = `${String(slotFn.arguments ?? "")}${String(fn.arguments ?? "")}`;
          for (const [key, value] of Object.entries(tc)) {
            if (["index", "id", "type", "function"].includes(key) || value === null || value === undefined) continue;
            if (
              value &&
              typeof value === "object" &&
              !Array.isArray(value) &&
              slot[key] &&
              typeof slot[key] === "object"
            ) {
              slot[key] = { ...(slot[key] as Record<string, unknown>), ...(value as Record<string, unknown>) };
            } else {
              slot[key] = value;
            }
          }
        }
        if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
      }
    }
    if (!done && finish === null) {
      throw new StreamInterrupted("the stream ended before its final chunk");
    }
    if (startedReasoning) host._on_stream("response.reasoning_summary_part.done", {});
    host._on_stream("response.output_item.done", {});
    host._on_stream("response.completed", {});
    const msg: TranscriptItem = {
      role: "assistant",
      content: content || (calls.size > 0 ? "" : null),
    };
    if (calls.size > 0) {
      const ordered = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
      ordered.forEach((call, index) => {
        if (!call.id) call.id = `call_${index}`;
      });
      msg.tool_calls = ordered;
    }
    if (reasoning) msg.reasoning_content = reasoning;
    if (reasoningDetails.length > 0) msg.reasoning_details = reasoningDetails;
    return {
      output: msg,
      usage: ChatProvider.usage(usage),
      model,
      status: finish === "length" ? "incomplete" : "completed",
      refusal: refused || finish === "content_filter" ? { type: "refusal" } : null,
      incomplete_details: finish === "length" ? { reason: "length" } : null,
    };
  }
}

export const chatInternals = {
  chatTarget,
  chatSendsReasoning,
  chatEffort,
  mistralId,
  markAnthropicCache,
  normalizeParts,
  dataUrl,
};
