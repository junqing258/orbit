import fs from "node:fs";
import path from "node:path";

import type {
  DigestResult,
  KernelConfig,
  ModelProvider,
  NormalizedResponse,
  ProviderHost,
  RawToolCall,
  RawUsage,
  ToolSpec,
  TranscriptItem,
} from "../types";
import {
  dataUrl,
  imageMime,
  IMAGE_REMOVED,
  postJson,
  StreamFailure,
  StreamInterrupted,
  textOf,
  plainText,
} from "./base";
import { sanitizeRequestExtra } from "./request-extra";

const MAX_TOKENS = 128_000;
const CACHE_BREAKPOINTS = 4;
const SYSTEM_MESSAGES = [
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-fable-5",
  "claude-mythos",
];
const NO_ADAPTIVE_THINKING = [
  "claude-haiku-4-5",
  "claude-sonnet-4-5",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4-0",
  "claude-sonnet-4-0",
  "claude-3",
];
const PROTECTED = new Set([
  "model",
  "messages",
  "system",
  "tools",
  "stream",
  "max_tokens",
  "thinking",
  "output_config",
  "tool_choice",
  "cache_control",
  "anthropic_version",
  "metadata",
]);

export function parseAnthropicModel(model: unknown): {
  model: string;
  contextWindow: number | null;
} {
  const raw = String(model ?? "").trim();
  const match = /^(.*?)\s*\[([^\]]+)\]\s*$/u.exec(raw);
  if (!match) return { model: raw, contextWindow: null };
  const name = match[1].trim() || raw;
  const tag = match[2].trim().toLowerCase();
  let contextWindow: number | null = null;
  if (tag === "1m") {
    contextWindow = 1_048_576;
  } else {
    const size = /^(\d+(?:\.\d+)?)\s*([km])$/u.exec(tag);
    if (size) {
      contextWindow = Math.round(
        Number(size[1]) * (size[2] === "m" ? 1_048_576 : 1024),
      );
    }
  }
  return { model: name, contextWindow };
}

export function claudeName(model: unknown): string {
  const name = String(model ?? "");
  const index = name.indexOf("claude-");
  return index >= 0 ? name.slice(index) : name;
}

export function takesSystem(model: string): boolean {
  const name = claudeName(model).toLowerCase();
  if (SYSTEM_MESSAGES.some((prefix) => name.startsWith(prefix))) return true;
  return /^claude-(?:opus|sonnet|haiku|fable)-(?:[6-9]|\d{2,})/u.test(name);
}

export function validImageSource(source: unknown): boolean {
  if (!source || typeof source !== "object" || Array.isArray(source)) return false;
  const record = source as Record<string, unknown>;
  if (record.type === "url") return typeof record.url === "string" && record.url.length > 0;
  return (
    record.type === "base64" &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(String(record.media_type)) &&
    typeof record.data === "string" &&
    record.data.length > 0
  );
}

function materializeBlock(
  block: TranscriptItem,
  workdir: string,
): TranscriptItem {
  if (validImageSource(block.source)) return block;
  const cache =
    "cache_control" in block ? { cache_control: block.cache_control } : {};
  const unavailable = (reason: string): TranscriptItem => ({
    type: "text",
    text: `[harness] image not sent: ${reason}`,
    ...cache,
  });
  const raw = block.path;
  if (typeof raw !== "string" || !raw) {
    return unavailable("missing or invalid source and no local image path.");
  }
  if (raw.includes("\x00")) return unavailable("local image path contains a NUL byte.");
  try {
    let resolved = raw;
    if (resolved.startsWith("~")) {
      resolved = path.join(process.env.HOME ?? "", resolved.slice(1));
    }
    if (!path.isAbsolute(resolved)) resolved = path.join(workdir, resolved);
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile()) return unavailable(`"${raw}" does not exist or is not a regular file.`);
    const head = Buffer.alloc(12);
    const fd = fs.openSync(resolved, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
    const mime = imageMime(head.subarray(0, bytesRead));
    if (!mime) return unavailable(`"${raw}" is not a supported PNG, JPEG, GIF or WEBP image.`);
    const data = fs.readFileSync(resolved);
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: mime,
        data: data.toString("base64"),
      },
      ...cache,
    };
  } catch (error) {
    return unavailable(
      `could not read "${raw}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function materializeContent(content: unknown, workdir: string): unknown {
  if (!Array.isArray(content)) return content;
  const out: unknown[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") {
      out.push(raw);
      continue;
    }
    const block = raw as TranscriptItem;
    if (block.type === "image") {
      out.push(materializeBlock(block, workdir));
    } else if (block.type === "tool_result" && Array.isArray(block.content)) {
      out.push({ ...block, content: materializeContent(block.content, workdir) });
    } else {
      out.push(block);
    }
  }
  return out;
}

export function materializeImages(
  items: TranscriptItem[],
  workdir: string,
): TranscriptItem[] {
  return items.map((item) =>
    Array.isArray(item.content)
      ? { ...item, content: materializeContent(item.content, workdir) }
      : item,
  );
}

export function markCachePoints(
  items: TranscriptItem[],
  points: number[],
): TranscriptItem[] {
  if (points.length === 0) return items;
  const out = [...items];
  for (const index of points) {
    const content = out[index]?.content;
    if (!Array.isArray(content) || content.length === 0) continue;
    const next = [...content];
    const last = next[next.length - 1];
    if (last && typeof last === "object") {
      next[next.length - 1] = {
        ...(last as Record<string, unknown>),
        cache_control: { type: "ephemeral" },
      };
      out[index] = { ...out[index], content: next };
    }
  }
  return out;
}

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic" as const;
  readonly imagePart = "an image block";

  user(parts: TranscriptItem[]): TranscriptItem {
    const content: TranscriptItem[] = [];
    for (const p of parts) {
      if (p.type === "input_image") {
        const parsed = dataUrl(String(p.image_url ?? ""));
        if (parsed) {
          content.push({
            type: "image",
            source: { type: "base64", media_type: parsed[0], data: parsed[1] },
          });
        } else {
          content.push({ type: "text", text: String(p.text ?? "") });
        }
      } else {
        content.push({ type: "text", text: String(p.text ?? "") });
      }
    }
    return { role: "user", content };
  }

  note(text: string): TranscriptItem {
    return { role: "user", content: [{ type: "text", text }] };
  }

  addNote(host: ProviderHost, text: string): void {
    const items = host.items;
    const last = (items[items.length - 1] ?? {}) as TranscriptItem;
    const system = takesSystem(host.cfg.model);
    if (system && last.role === "system" && typeof last.content === "string") {
      last.content = `${last.content}\n${text}`;
    } else if (system && last.role === "user") {
      items.push({ role: "system", content: text });
    } else {
      items.push(this.note(text));
    }
  }

  pairCalls(items: TranscriptItem[], text: string): number {
    const missing = new Set(this.openCalls(items));
    let added = 0;
    let i = 0;
    while (i < items.length) {
      const item = items[i];
      const content = item.content;
      const ids =
        item.role === "assistant" && Array.isArray(content)
          ? content
              .filter(
                (b): b is TranscriptItem =>
                  Boolean(b) && typeof b === "object" && (b as TranscriptItem).type === "tool_use",
              )
              .map((b) => String(b.id ?? ""))
          : [];
      const blocks = ids
        .filter((id) => missing.has(id))
        .map((id) => ({
          type: "tool_result",
          tool_use_id: id,
          content: text,
          is_error: true,
        }));
      if (blocks.length > 0) {
        items.splice(i + 1, 0, { role: "user", content: blocks });
        added += blocks.length;
        i += 1;
      }
      i += 1;
    }
    return added;
  }

  static cachePoints(ends: number[], messages: TranscriptItem[]): number[] {
    const cacheable = (m: TranscriptItem): boolean => {
      const c = m.content;
      if (!["user", "assistant"].includes(String(m.role)) || !Array.isArray(c) || c.length === 0) return false;
      const last = c[c.length - 1];
      if (!last || typeof last !== "object") return false;
      const block = last as TranscriptItem;
      if (block.type === "thinking" || block.type === "redacted_thinking") return false;
      if (block.type === "text" && !block.text) return false;
      return !("cache_control" in block);
    };
    let used = 0;
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (b && typeof b === "object" && "cache_control" in (b as TranscriptItem)) used += 1;
      }
    }
    const points: number[] = [];
    const sorted = [...new Set(ends)].sort((a, b) => b - a);
    for (const end of sorted) {
      if (points.length >= CACHE_BREAKPOINTS - 1 - used) break;
      let i = Math.min(end - 1, messages.length - 2);
      while (i >= 0 && !cacheable(messages[i])) i -= 1;
      if (i >= 0 && !points.includes(i)) points.push(i);
    }
    return points.sort((a, b) => a - b);
  }

  toolResult(callId: string, output: string, isError?: boolean): TranscriptItem {
    return {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: callId,
          content: output,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    };
  }

  static cleanBlock(block: TranscriptItem): TranscriptItem {
    const out: TranscriptItem = {};
    for (const [key, value] of Object.entries(block)) {
      if (value !== null && value !== undefined) out[key] = value;
    }
    return out;
  }

  digest(resp: NormalizedResponse, keepReasoning = true): DigestResult {
    const output = Array.isArray(resp.output) ? resp.output : [];
    const blocks = output
      .filter(
        (b) =>
          keepReasoning ||
          !["thinking", "redacted_thinking"].includes(String(b.type)),
      )
      .map((b) => AnthropicProvider.cleanBlock(b));
    let text = "";
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string") text += b.text;
    }
    const calls: RawToolCall[] = [];
    const cut = resp.stop_reason === "max_tokens" || resp.stop_reason === "refusal";
    for (const b of blocks) {
      if (b.type === "tool_use") {
        calls.push({
          call_id: String(b.id ?? ""),
          name: String(b.name ?? ""),
          arguments: JSON.stringify(b.input ?? {}),
          invalid: cut
            ? "the response was cut off before this call was complete; it was not run"
            : null,
        });
      }
    }
    return {
      items: blocks.length > 0 ? [{ role: "assistant", content: blocks }] : [],
      calls,
      text,
    };
  }

  openCalls(items: TranscriptItem[]): string[] {
    const answered = new Set<string>();
    for (const item of items) {
      if (item.role === "user" && Array.isArray(item.content)) {
        for (const b of item.content) {
          if (b && typeof b === "object" && (b as TranscriptItem).type === "tool_result") {
            answered.add(String((b as TranscriptItem).tool_use_id ?? ""));
          }
        }
      }
    }
    const out: string[] = [];
    for (const item of items) {
      if (item.role !== "assistant" || !Array.isArray(item.content)) continue;
      for (const b of item.content) {
        if (
          b &&
          typeof b === "object" &&
          (b as TranscriptItem).type === "tool_use" &&
          typeof (b as TranscriptItem).id === "string" &&
          !answered.has(String((b as TranscriptItem).id))
        ) {
          out.push(String((b as TranscriptItem).id));
        }
      }
    }
    return out;
  }

  stripImages(items: TranscriptItem[]): number {
    let removed = 0;
    const clean = (content: unknown[]): unknown[] => {
      const out: unknown[] = [];
      for (const raw of content) {
        if (!raw || typeof raw !== "object") {
          out.push(raw);
          continue;
        }
        const b = raw as TranscriptItem;
        if (b.type === "image") {
          removed += 1;
          out.push({ type: "text", text: IMAGE_REMOVED });
        } else if (b.type === "tool_result" && Array.isArray(b.content)) {
          out.push({ ...b, content: clean(b.content) });
        } else {
          out.push(raw);
        }
      }
      return out;
    };
    for (const item of items) {
      if (Array.isArray(item.content)) item.content = clean(item.content);
    }
    return removed;
  }

  stripReasoning(items: TranscriptItem[]): number {
    let removed = 0;
    for (const item of items) {
      if (item.role === "assistant" && Array.isArray(item.content)) {
        const before = item.content.length;
        const kept = item.content.filter(
          (b) =>
            !(
              b &&
              typeof b === "object" &&
              ["thinking", "redacted_thinking"].includes(String((b as TranscriptItem).type))
            ),
        );
        removed += before - kept.length;
        item.content = kept;
      }
    }
    return removed;
  }

  static sendable(items: TranscriptItem[]): TranscriptItem[] {
    const ok = (block: unknown): boolean => {
      if (!block || typeof block !== "object") return true;
      const b = block as TranscriptItem;
      if (b.type === "thinking") return Boolean(b.signature);
      if (b.type === "redacted_thinking") return Boolean(b.data);
      if (b.type === "text") return Boolean(b.text);
      return true;
    };
    const out: TranscriptItem[] = [];
    for (const item of items) {
      const content = item.content;
      if (Array.isArray(content)) {
        const kept = content.filter(ok);
        if (kept.length === 0) continue;
        out.push(
          kept.length === content.length
            ? item
            : { ...item, content: kept },
        );
      } else if (!content) {
        continue;
      } else {
        out.push(item);
      }
    }
    return out;
  }

  static joinedResults(messages: TranscriptItem[]): TranscriptItem[] {
    const results = (m: TranscriptItem): boolean =>
      m.role === "user" &&
      Array.isArray(m.content) &&
      m.content.length > 0 &&
      m.content.every(
        (b) => Boolean(b) && typeof b === "object" && (b as TranscriptItem).type === "tool_result",
      );
    const out: TranscriptItem[] = [];
    for (const message of messages) {
      if (
        out.length > 0 &&
        results(message) &&
        results(out[out.length - 1])
      ) {
        const prev = out[out.length - 1];
        out[out.length - 1] = {
          ...prev,
          content: [...(prev.content as unknown[]), ...(message.content as unknown[])],
        };
      } else {
        out.push(message);
      }
    }
    return out;
  }

  tools(specs: ToolSpec[]): unknown[] {
    return specs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      input_schema: spec.parameters,
      eager_input_streaming: true,
    }));
  }

  params(host: ProviderHost): Record<string, unknown> {
    const cfg: KernelConfig = host.cfg;
    const parsed = parseAnthropicModel(cfg.model);
    const model = parsed.model;
    const old = NO_ADAPTIVE_THINKING.some((prefix) => claudeName(model).startsWith(prefix));
    const maxTokens = Number(cfg.max_output_tokens || (old ? 64_000 : MAX_TOKENS));
    const workdir = cfg.workdir || process.cwd();
    let messages = AnthropicProvider.joinedResults(
      AnthropicProvider.sendable(host.items),
    );
    messages = materializeImages(messages, workdir);
    const system = takesSystem(model);
    messages = messages.map((m, i) => {
      if (
        m.role === "system" &&
        !(
          system &&
          (i + 1 === messages.length || messages[i + 1].role === "assistant")
        )
      ) {
        return { ...m, role: "user" };
      }
      return m;
    });
    const params: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      system: host.prompt,
      messages,
      tools: this.tools(host.tools),
      cache_control: { type: "ephemeral" },
    };
    const effort = String(cfg.reasoning_effort ?? "medium");
    if (!old && (effort === "none" || effort === "off")) {
      params.thinking = { type: "disabled" };
    } else if (!old) {
      const thinking: Record<string, unknown> = { type: "adaptive" };
      if (cfg.reasoning_summary) thinking.display = "summarized";
      params.thinking = thinking;
      params.output_config = { effort };
    }
    if (cfg.parallel_tool_calls === false) {
      params.tool_choice = { type: "auto", disable_parallel_tool_use: true };
    }
    const extra = sanitizeRequestExtra(cfg.request_extra, PROTECTED);
    return { ...params, ...extra };
  }

  headers(host: ProviderHost): Record<string, string> {
    const cfg = host.cfg;
    const headers: Record<string, string> = {
      "anthropic-version": cfg.anthropicVersion ?? "2023-06-01",
    };
    const betas = new Set<string>(
      Array.isArray(cfg.anthropicBeta) ? cfg.anthropicBeta : [],
    );
    const parsed = parseAnthropicModel(cfg.model);
    if (
      parsed.contextWindow != null &&
      parsed.contextWindow >= 1_000_000 &&
      parsed.model.toLowerCase().startsWith("claude-")
    ) {
      betas.add("context-1m-2025-08-07");
    }
    if (betas.size > 0) {
      headers["anthropic-beta"] = [...betas].join(",");
    }
    return headers;
  }

  async send(
    host: ProviderHost,
    token: string | null,
    _kind: string,
  ): Promise<NormalizedResponse> {
    const cfg = host.cfg;
    if (!token && !cfg.apiKey) {
      throw new StreamFailure(
        "authentication_error",
        JSON.stringify({
          error: {
            type: "authentication_error",
            message: "Anthropic API key is required",
          },
        }),
      );
    }
    const params = this.params(host);
    const messages = params.messages as TranscriptItem[];
    const points = AnthropicProvider.cachePoints(host.request_ends, messages);
    const wire = points.length > 0
      ? { ...params, messages: markCachePoints(messages, points) }
      : params;
    const url = `${(cfg.api_base || "https://api.anthropic.com").replace(/\/+$/u, "")}/v1/messages`;
    const out = await postJson({
      host,
      url: url.replace(/\/v1\/v1\//u, "/v1/"),
      headers: this.headers(host),
      body: wire,
      key: "messages",
      cachePoints: points,
      token,
      stream: cfg.stream !== false,
      streamReader: async (lines) => this.readStream(lines, host),
    });
    if (!out || typeof out !== "object" || Array.isArray(out)) {
      throw new StreamInterrupted("the API returned a non-object response");
    }
    const record = out as TranscriptItem;
    // Non-streaming JSON reply.
    if (!("status" in record)) {
      if (!record.stop_reason) {
        throw new StreamInterrupted("the stream ended before message_stop (no stop_reason)");
      }
      return this.normalize(record, host, messages.length);
    }
    return record as unknown as NormalizedResponse;
  }

  private normalize(
    data: TranscriptItem,
    host: ProviderHost,
    messageCount: number,
  ): NormalizedResponse {
    host.request_ends = [...host.request_ends, messageCount].slice(-3);
    const usage = (data.usage as Record<string, unknown>) ?? {};
    const read = Number(usage.cache_read_input_tokens ?? 0);
    const written = Number(usage.cache_creation_input_tokens ?? 0);
    const stop = typeof data.stop_reason === "string" ? data.stop_reason : null;
    const details: Record<string, unknown> = { reason: stop };
    if (data.stop_details) details.stop_details = data.stop_details;
    const status =
      stop === "max_tokens" || stop === "model_context_window_exceeded"
        ? "incomplete"
        : "completed";
    const rawUsage: RawUsage = {
      input_tokens: Number(usage.input_tokens ?? 0) + read + written,
      input_tokens_details: { cached_tokens: read, cache_write_tokens: written },
      output_tokens: Number(usage.output_tokens ?? 0),
      output_tokens_details: { reasoning_tokens: 0 },
    };
    return {
      output: Array.isArray(data.content) ? (data.content as TranscriptItem[]) : [],
      model: typeof data.model === "string" ? data.model : null,
      stop_reason: stop,
      status,
      incomplete_details: ["max_tokens", "refusal", "model_context_window_exceeded"].includes(
        String(stop),
      )
        ? details
        : null,
      refusal:
        stop === "refusal"
          ? ((data.stop_details as Record<string, unknown>) ?? { type: "refusal" })
          : null,
      input_transformations: data.input_transformations,
      usage: rawUsage,
    };
  }

  async readStream(
    lines: AsyncIterable<{ event: string | null; data: string }>,
    host: ProviderHost,
  ): Promise<NormalizedResponse> {
    type BlockState = {
      type: string;
      block: TranscriptItem;
      partialJson: string;
    };
    const blocks = new Map<number, BlockState>();
    let message: TranscriptItem = {};
    let stopReason: string | null = null;
    let stopDetails: unknown = null;
    let inputTransformations: unknown = null;
    let usage: Record<string, unknown> = {};
    let sawStop = false;
    const kinds = new Map<number, string>();

    for await (const { event, data } of lines) {
      if (data.trim() === "[DONE]") break;
      let parsed: TranscriptItem;
      try {
        parsed = JSON.parse(data) as TranscriptItem;
      } catch {
        continue;
      }
      const type = typeof parsed.type === "string" ? parsed.type : event ?? "";
      switch (type) {
        case "message_start": {
          message = (parsed.message as TranscriptItem) ?? {};
          usage = { ...((message.usage as Record<string, unknown>) ?? {}) };
          break;
        }
        case "content_block_start": {
          const index = Number(parsed.index ?? 0);
          const contentBlock = ((parsed.content_block as TranscriptItem) ?? {}) as TranscriptItem;
          const blockType = String(contentBlock.type ?? "");
          kinds.set(index, blockType);
          const block: TranscriptItem = { ...contentBlock };
          if (blockType === "tool_use") {
            block.input = block.input ?? {};
          }
          blocks.set(index, { type: blockType, block, partialJson: "" });
          if (blockType === "thinking") {
            host._on_stream("response.reasoning_summary_part.added", {});
          }
          break;
        }
        case "content_block_delta": {
          const index = Number(parsed.index ?? 0);
          const delta = (parsed.delta as TranscriptItem) ?? {};
          const state = blocks.get(index);
          if (!state) break;
          const deltaType = String(delta.type ?? "");
          if (deltaType === "text_delta") {
            state.block.text = `${String(state.block.text ?? "")}${String(delta.text ?? "")}`;
            host._on_stream("response.output_text.delta", { delta: String(delta.text ?? "") });
          } else if (deltaType === "thinking_delta") {
            state.block.thinking = `${String(state.block.thinking ?? "")}${String(delta.thinking ?? "")}`;
            host._on_stream("response.reasoning_summary_text.delta", {
              delta: String(delta.thinking ?? ""),
            });
          } else if (deltaType === "signature_delta") {
            state.block.signature = `${String(state.block.signature ?? "")}${String(delta.signature ?? "")}`;
          } else if (deltaType === "input_json_delta") {
            state.partialJson += String(delta.partial_json ?? "");
          } else if (deltaType === "citations_delta") {
            if (Array.isArray(state.block.citations)) {
              state.block.citations.push(delta.citation);
            } else {
              state.block.citations = [delta.citation];
            }
          }
          break;
        }
        case "content_block_stop": {
          const index = Number(parsed.index ?? 0);
          const state = blocks.get(index);
          if (state && state.type === "tool_use") {
            if (state.partialJson) {
              try {
                state.block.input = JSON.parse(state.partialJson);
              } catch {
                state.block.input = {};
              }
            }
          }
          const kind = kinds.get(index);
          host._on_stream(
            kind === "thinking" ? "response.reasoning_summary_part.done" : "response.output_item.done",
            {},
          );
          break;
        }
        case "message_delta": {
          const delta = (parsed.delta as TranscriptItem) ?? {};
          if (typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
          if (delta.stop_details) stopDetails = delta.stop_details;
          if (parsed.usage && typeof parsed.usage === "object") {
            usage = { ...usage, ...(parsed.usage as Record<string, unknown>) };
          }
          break;
        }
        case "message_stop": {
          sawStop = true;
          host._on_stream("response.completed", {});
          break;
        }
        case "error": {
          const err = (parsed.error as Record<string, unknown>) ?? {};
          throw new StreamFailure(
            typeof err.type === "string" ? err.type : null,
            JSON.stringify({ error: err }),
          );
        }
        case "ping":
          break;
        default:
          break;
      }
    }
    if (!sawStop || !stopReason) {
      host._check_cancel();
      throw new StreamInterrupted("the stream ended before message_stop (no stop_reason)");
    }
    const orderedBlocks = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, state]) => AnthropicProvider.cleanBlock(state.block));
    const data: TranscriptItem = {
      model: message.model ?? null,
      content: orderedBlocks,
      stop_reason: stopReason,
      stop_details: stopDetails,
      usage,
      input_transformations: inputTransformations ?? message.input_transformations,
    };
    return this.normalize(data, host, host.items.length);
  }
}

export const anthropicInternals = {
  parseAnthropicModel,
  claudeName,
  takesSystem,
  materializeImages,
  markCachePoints,
  plainText,
  textOf,
};
