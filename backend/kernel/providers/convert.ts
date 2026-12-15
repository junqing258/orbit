import crypto from "node:crypto";

import type { ProviderFormat, TranscriptItem } from "../types";
import { dataUrl, plainText, textOf } from "./base";
import { ChatProvider } from "./chat";

const FORMAT_NAMES: Record<ProviderFormat, string> = {
  "openai-responses": "OpenAI Responses",
  "anthropic": "Anthropic Messages",
  "openai-chat": "Chat Completions",
};

export { FORMAT_NAMES };

const OTHER_URL_IMAGE =
  "[harness] an image that was not inline data was left out when the transcript changed format";
const ANTHROPIC_TOOL_ID = /^[a-zA-Z0-9_-]{1,64}$/u;

function anthropicId(raw: unknown, mapping: Record<string, string>): string {
  const s = String(raw ?? "");
  if (s in mapping) return mapping[s];
  if (ANTHROPIC_TOOL_ID.test(s) && !Object.values(mapping).includes(s)) {
    mapping[s] = s;
    return s;
  }
  const stem = s.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 48).replace(/^_+|_+$/gu, "") || "call";
  const cand = `${stem}_${crypto.createHash("sha256").update(s).digest("hex").slice(0, 12)}`.slice(0, 64);
  mapping[s] = cand;
  return cand;
}

function anthropicParts(content: unknown): TranscriptItem[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: TranscriptItem[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const p = raw as TranscriptItem;
    const t = p.type;
    if ((t === "input_text" || t === "output_text" || t === "text") && p.text) {
      out.push({ type: "text", text: p.text });
    } else if (t === "refusal" && p.refusal) {
      out.push({ type: "text", text: p.refusal });
    } else if (t === "input_image" || t === "image_url") {
      const rawUrl = p.image_url;
      const url =
        rawUrl && typeof rawUrl === "object"
          ? (rawUrl as TranscriptItem).url
          : rawUrl;
      const parsed = dataUrl(String(url ?? ""));
      out.push(
        parsed
          ? {
              type: "image",
              source: { type: "base64", media_type: parsed[0], data: parsed[1] },
            }
          : { type: "text", text: OTHER_URL_IMAGE },
      );
    }
  }
  return out;
}

export function toAnthropic(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const idMap: Record<string, string> = {};
  const push = (role: string, blocks: TranscriptItem[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (role === "assistant" && last && last.role === "assistant") {
      (last.content as TranscriptItem[]).push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };
  for (const item of items) {
    const t = item.type;
    const role = item.role;
    if (t === "function_call") {
      let input: unknown = {};
      try {
        input = JSON.parse(String(item.arguments ?? "{}"));
      } catch {
        input = {};
      }
      push("assistant", [
        {
          type: "tool_use",
          id: anthropicId(item.call_id, idMap),
          name: item.name,
          input: input && typeof input === "object" && !Array.isArray(input) ? input : {},
        },
      ]);
    } else if (t === "function_call_output") {
      const output = item.output;
      push("user", [
        {
          type: "tool_result",
          tool_use_id: anthropicId(item.call_id, idMap),
          content:
            typeof output === "string"
              ? output
              : anthropicParts(output).length > 0
                ? anthropicParts(output)
                : "",
        },
      ]);
    } else if (t === "reasoning") {
      continue;
    } else if (role === "developer" || role === "system") {
      out.push({ role: "system", content: plainText(item.content) });
    } else if (role === "user" || role === "assistant") {
      push(String(role), anthropicParts(item.content));
    }
  }
  return out;
}

function responsesParts(blocks: unknown[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as TranscriptItem;
    const t = b.type;
    if ((t === "text" || t === "input_text" || t === "output_text") && b.text) {
      out.push({ type: "input_text", text: b.text });
    } else if (t === "image") {
      const src = (b.source as TranscriptItem) ?? {};
      out.push(
        src.type === "base64"
          ? {
              type: "input_image",
              image_url: `data:${String(src.media_type)};base64,${String(src.data)}`,
            }
          : { type: "input_text", text: OTHER_URL_IMAGE },
      );
    } else if (t === "image_url") {
      const rawUrl = b.image_url;
      const url =
        rawUrl && typeof rawUrl === "object"
          ? (rawUrl as TranscriptItem).url
          : rawUrl;
      if (url) out.push({ type: "input_image", image_url: String(url) });
    } else if (t === "input_image" && b.image_url) {
      out.push({ type: "input_image", image_url: String(b.image_url) });
    }
  }
  return out;
}

export function toResponses(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  for (const item of items) {
    const role = item.role;
    const c = item.content;
    if (role === "system") {
      out.push({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: plainText(c) }],
      });
      continue;
    }
    const blocks: TranscriptItem[] =
      typeof c === "string"
        ? [{ type: "text", text: c }]
        : Array.isArray(c)
          ? c.filter((b): b is TranscriptItem => Boolean(b) && typeof b === "object")
          : [];
    if (role === "assistant") {
      let texts: TranscriptItem[] = [];
      for (const b of blocks) {
        if (b.type === "text" && b.text) {
          texts.push({ type: "output_text", text: b.text });
        } else if (b.type === "tool_use") {
          if (texts.length > 0) {
            out.push({ type: "message", role: "assistant", content: texts });
            texts = [];
          }
          out.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      if (texts.length > 0) out.push({ type: "message", role: "assistant", content: texts });
    } else if (role === "user") {
      let parts: TranscriptItem[] = [];
      for (const b of blocks) {
        if (b.type === "tool_result") {
          const rc = b.content;
          const sub = Array.isArray(rc) ? responsesParts(rc) : [];
          const text = Array.isArray(rc) ? plainText(rc) : String(rc ?? "");
          out.push({ type: "function_call_output", call_id: b.tool_use_id, output: text });
          const images = sub.filter((p) => p.type === "input_image");
          if (images.length > 0) {
            out.push({ type: "message", role: "user", content: images });
          }
        } else {
          parts = parts.concat(responsesParts([b]));
        }
      }
      if (parts.length > 0) out.push({ type: "message", role: "user", content: parts });
    }
  }
  return out;
}

export function responsesToChat(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const chat = new ChatProvider();
  for (const item of items) {
    const t = item.type;
    const role = item.role;
    if (t === "reasoning") continue;
    if (t === "function_call") {
      const call = {
        id: item.call_id,
        type: "function",
        function: { name: item.name ?? "", arguments: item.arguments ?? "{}" },
      };
      const last = out[out.length - 1];
      if (last && last.role === "assistant") {
        if (!Array.isArray(last.tool_calls)) last.tool_calls = [];
        (last.tool_calls as unknown[]).push(call);
      } else {
        out.push({ role: "assistant", content: "", tool_calls: [call] });
      }
    } else if (t === "function_call_output") {
      const o = item.output;
      out.push({
        role: "tool",
        tool_call_id: item.call_id,
        content: typeof o === "string" ? o : plainText(o),
      });
    } else if (role === "developer" || role === "system") {
      out.push(chat.note(plainText(item.content)));
    } else if (role === "user") {
      const c = item.content;
      out.push({
        role: "user",
        content: typeof c === "string" ? c : chat.user(responsesParts(Array.isArray(c) ? c : [])),
      });
    } else if (role === "assistant") {
      const text = plainText(item.content);
      if (text) {
        const last = out[out.length - 1];
        if (last && last.role === "assistant" && !last.tool_calls) {
          last.content = `${String(last.content ?? "")}${text}`;
        } else {
          out.push({ role: "assistant", content: text });
        }
      }
    }
  }
  return out;
}

export function chatToResponses(items: TranscriptItem[]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  for (const item of items) {
    const role = item.role;
    const c = item.content;
    if (role === "system" || role === "developer") {
      out.push({
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: plainText(c) }],
      });
    } else if (role === "user") {
      const parts =
        typeof c === "string"
          ? [{ type: "input_text", text: c }]
          : responsesParts(Array.isArray(c) ? c : []);
      if (parts.length > 0) out.push({ type: "message", role: "user", content: parts });
    } else if (role === "assistant") {
      const text = plainText(c);
      if (text) {
        out.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      for (const rawCall of (Array.isArray(item.tool_calls) ? item.tool_calls : []) as TranscriptItem[]) {
        const fn = (rawCall.function as TranscriptItem) ?? {};
        out.push({
          type: "function_call",
          call_id: rawCall.id,
          name: fn.name,
          arguments: fn.arguments || "{}",
        });
      }
    } else if (role === "tool") {
      out.push({
        type: "function_call_output",
        call_id: item.tool_call_id,
        output: typeof c === "string" ? c : plainText(c),
      });
    }
  }
  return out;
}

export function convert(
  items: TranscriptItem[],
  src: ProviderFormat,
  dst: ProviderFormat,
): TranscriptItem[] | null {
  if (src === dst) return items;
  const intoResponses: Partial<Record<ProviderFormat, (x: TranscriptItem[]) => TranscriptItem[]>> = {
    "openai-responses": (x) => x,
    "anthropic": toResponses,
    "openai-chat": chatToResponses,
  };
  const fromResponses: Partial<Record<ProviderFormat, (x: TranscriptItem[]) => TranscriptItem[]>> = {
    "openai-responses": (x) => x,
    "anthropic": toAnthropic,
    "openai-chat": responsesToChat,
  };
  const into = intoResponses[src];
  const from = fromResponses[dst];
  if (!into || !from) return null;
  return from(into(items));
}

export const convertInternals = {
  anthropicId,
  anthropicParts,
  responsesParts,
  textOf,
};
