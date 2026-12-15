/** Provider primitives shared by Responses, Chat Completions and Anthropic. */
import { CancelledError } from "../errors";
import {
  readResponseText,
  transportRequest,
  TransportError,
  type TransportResponse,
} from "../transport";
import type { ProviderHost, TranscriptItem } from "../types";
import { jsonClone } from "../../util";

export class StreamFailure extends Error {
  readonly code: string | null;
  readonly body: string;
  retryAfter: number | null;
  constructor(code: string | null, body: string, retryAfter: number | null = null) {
    super(`${code ?? "error"}: ${body.slice(0, 2000)}`);
    this.name = "StreamFailure";
    this.code = code;
    this.body = body;
    this.retryAfter = retryAfter;
    if (retryAfter === null) {
      try {
        const data = JSON.parse(body) as Record<string, unknown>;
        const error = (data.error ?? data) as Record<string, unknown>;
        if (typeof error.retry_after_ms === "number") {
          this.retryAfter = parseRetryAfterValue(String(error.retry_after_ms / 1000));
        }
      } catch {
        // Keep null.
      }
    }
  }
}

export class StreamInterrupted extends Error {
  constructor(message = "the stream ended before its final event") {
    super(message);
    this.name = "StreamInterrupted";
  }
}

export class StreamStalled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamStalled";
  }
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfter: number | null;
  constructor(status: number, body: string, retryAfter: number | null = null) {
    super(`HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

export function parseRetryAfterValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, (date - Date.now()) / 1000);
  return null;
}

export function retryAfterFromHeaders(headers: Record<string, string>): number | null {
  const raw = headers["retry-after"] ?? headers["Retry-After"];
  return raw ? parseRetryAfterValue(raw) : null;
}

export interface SseLine {
  event: string | null;
  data: string;
}

const KEEPALIVE_DATA = /^data:\s*\{\s*"type"\s*:\s*"(?:ping|keepalive)"/u;

function isKeepaliveDataLine(line: string): boolean {
  if (!line.startsWith("data:")) return false;
  if (KEEPALIVE_DATA.test(line)) return true;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return false;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      if (parsed.usage) return false;
      return choices.every((choice) => {
        if (!choice || typeof choice !== "object") return false;
        const record = choice as Record<string, unknown>;
        if (record.finish_reason !== undefined && record.finish_reason !== null) return false;
        const delta = (record.delta as Record<string, unknown> | undefined) ?? {};
        return (
          !delta.content &&
          !delta.reasoning_content &&
          !delta.reasoning &&
          !delta.tool_calls &&
          !delta.reasoning_details
        );
      });
    }
  } catch {
    return false;
  }
  return false;
}

/** Decode a byte stream incrementally as UTF-8 and split it into SSE events. */
export async function* iterSseFromStream(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  watch?: StallWatch,
): AsyncGenerator<SseLine> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let event: string | null = null;
  let data: string[] = [];
  const processLine = (line: string): SseLine | null => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length === 0) {
      if (data.length > 0) {
        const result = { event, data: data.join("\n") };
        event = null;
        data = [];
        return result;
      }
      event = null;
      return null;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    return null;
  };
  for await (const raw of stream) {
    const text = typeof raw === "string" ? raw : decoder.decode(raw, { stream: true });
    buffer += text;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (watch && !isKeepaliveDataLine(line)) {
        if (line.startsWith("data:")) watch.data();
      }
      const eventValue = processLine(line);
      if (eventValue) yield eventValue;
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const line = buffer;
    if (watch && line.startsWith("data:") && !isKeepaliveDataLine(line)) {
      watch.data();
    }
    const eventValue = processLine(line);
    if (eventValue) yield eventValue;
  }
  if (data.length > 0) {
    yield { event, data: data.join("\n") };
  }
  watch?.ended();
}

export async function* collectSseLines(
  stream: AsyncIterable<string>,
): AsyncGenerator<SseLine> {
  let event: string | null = null;
  let data: string[] = [];
  for await (let line of stream) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line) {
      if (data.length > 0) {
        yield { event, data: data.join("\n") };
        event = null;
        data = [];
      } else {
        event = null;
      }
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (data.length > 0) yield { event, data: data.join("\n") };
}

export interface StreamReadResult {
  items: Array<[number, TranscriptItem]>;
  final: Record<string, unknown>;
}

/** Assemble a streamed Responses API call into the non-streamed response shape. */
export async function readResponsesStream(
  lines: AsyncIterable<SseLine>,
  listener?: (kind: string, data: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const items: Array<[number, TranscriptItem]> = [];
  for await (const { event, data } of lines) {
    if (data.trim() === "[DONE]") break;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const kind = (typeof parsed.type === "string" ? parsed.type : null) ?? event ?? "";
    listener?.(kind, parsed);
    if (kind === "response.output_item.done" && parsed.item && typeof parsed.item === "object") {
      const index =
        typeof parsed.output_index === "number" ? parsed.output_index : items.length;
      items.push([index, parsed.item as TranscriptItem]);
    } else if (kind === "response.completed" || kind === "response.incomplete") {
      const final = { ...((parsed.response as Record<string, unknown>) ?? {}) };
      if (items.length > 0) {
        final.output = [...items]
          .sort((a, b) => a[0] - b[0])
          .map(([, item]) => item);
      }
      return final;
    } else if (kind === "response.failed") {
      const response = (parsed.response as Record<string, unknown>) ?? {};
      const err = (response.error as Record<string, unknown>) ?? {};
      const code = typeof err.code === "string" ? err.code : null;
      throw new StreamFailure(code, JSON.stringify({ error: err }));
    } else if (kind === "error") {
      const errorObj = parsed.error as Record<string, unknown> | undefined;
      const code =
        (typeof parsed.code === "string" ? parsed.code : null) ??
        (errorObj && typeof errorObj.code === "string" ? errorObj.code : null);
      throw new StreamFailure(code, data);
    }
  }
  throw new StreamInterrupted("the stream ended before response.completed");
}

export function checkJsonReply(
  data: unknown,
  complete: (value: Record<string, unknown>) => boolean,
): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new StreamInterrupted("the API returned a non-object instead of a response object");
  }
  const record = data as Record<string, unknown>;
  if (record.error) {
    const errorObject =
      typeof record.error === "object" && record.error !== null
        ? (record.error as Record<string, unknown>)
        : { message: String(record.error) };
    const code =
      (typeof errorObject.code === "string" ? errorObject.code : null) ??
      (typeof errorObject.type === "string" ? errorObject.type : null);
    throw new StreamFailure(code, JSON.stringify({ error: errorObject }));
  }
  if (!complete(record)) {
    throw new StreamInterrupted(
      `the API returned an unfinished response: ${JSON.stringify(record).slice(0, 500)}`,
    );
  }
  return record;
}

export class StallWatch {
  private lastData: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  fired = false;
  readonly limitMs: number;
  private readonly abort: () => void;

  constructor(abort: () => void, limitMs: number) {
    this.abort = abort;
    this.limitMs = limitMs;
    this.lastData = Date.now();
  }

  data(): void {
    this.lastData = Date.now();
  }

  start(): this {
    this.data();
    this.schedule();
    return this;
  }

  private schedule(): void {
    if (this.stopped || this.fired) return;
    const remaining = this.lastData + this.limitMs - Date.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped || this.fired) return;
      const left = this.lastData + this.limitMs - Date.now();
      if (left > 0) {
        this.schedule();
        return;
      }
      this.fired = true;
      try {
        this.abort();
      } catch {
        // Ignore.
      }
    }, Math.max(1, Math.min(remaining, 250)));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  ended(): void {
    if (this.fired) throw this.error();
  }

  error(): StreamStalled {
    return new StreamStalled(
      `only keep-alives and no reply data for ${this.limitMs / 1000} s`,
    );
  }
}

export function imageMime(data: Buffer): string {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  const gif = data.subarray(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

export function dataUrl(url: string): [mediaType: string, data: string] | null {
  if (!url.startsWith("data:") || !url.includes(";base64,")) return null;
  const rest = url.slice(5);
  const index = rest.indexOf(";base64,");
  return [rest.slice(0, index), rest.slice(index + ";base64,".length)];
}

export function textOf(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  let text = "";
  for (const part of parts) {
    if (part && typeof part === "object") {
      const record = part as Record<string, unknown>;
      const type = record.type;
      if ((type === "text" || type === "output_text" || type === "input_text") && typeof record.text === "string") {
        text += record.text;
      }
    }
  }
  return text;
}

export function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (part && typeof part === "object") {
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string" && ["text", "input_text", "output_text"].includes(String(record.type))) {
        text += record.text;
      }
    }
  }
  return text;
}

export const IMAGE_REMOVED =
  "[harness] an attached image was removed because the API rejected it as invalid image data]";

export function responseTimeoutMs(host: ProviderHost): number {
  const value = host.cfg.stream_idle_timeout_ms;
  return Math.max(1, typeof value === "number" ? value : 300_000);
}

export const KEEPALIVE_GRACE = 4;

export function stallTimeoutMs(host: ProviderHost): number {
  return responseTimeoutMs(host) * KEEPALIVE_GRACE;
}

export interface PostOptions {
  host: ProviderHost;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /** Called with the item list or messages for trace logging. */
  key: string;
  cachePoints?: number[];
  token?: string | null;
  onStreamEvent?: (kind: string, data: Record<string, unknown>) => void;
  streamReader?: (lines: AsyncIterable<SseLine>) => Promise<unknown>;
  stream?: boolean;
}

function authHeaders(host: ProviderHost, tokenOverride?: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  const mode = host.cfg.authMode ?? "bearer";
  const key = (tokenOverride ?? host.cfg.apiKey)?.trim();
  if (key && mode === "bearer") headers.Authorization = `Bearer ${key}`;
  else if (key && mode === "x-api-key") headers["x-api-key"] = key;
  if (host.cfg.headers) {
    for (const [name, value] of Object.entries(host.cfg.headers)) {
      if (typeof value === "string") headers[name] = value;
    }
  }
  return headers;
}

export { authHeaders };

function wrapTransportError(error: unknown, host: ProviderHost): never {
  host._check_cancel();
  if (error instanceof TransportError) {
    if (error.kind === "aborted") throw new CancelledError();
    throw error;
  }
  throw error;
}

/** POST a JSON request and read the streamed or JSON reply with stall and timeout handling. */
export async function postJson(options: PostOptions): Promise<unknown> {
  const { host, url, body } = options;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...authHeaders(host, options.token),
    ...options.headers,
  };
  host.sending(body, options.key, options.cachePoints);
  const requestController = new AbortController();
  const onHostAbort = () => requestController.abort();
  if (host.signal) {
    if (host.signal.aborted) {
      host._check_cancel();
      throw new CancelledError();
    }
    host.signal.addEventListener("abort", onHostAbort, { once: true });
  }
  let response: TransportResponse | null = null;
  let watch: StallWatch | null = null;
  try {
    response = await transportRequest({
      url,
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: requestController.signal,
      transport: host.cfg.transport,
      connectTimeoutMs: typeof host.cfg.connect_timeout_ms === "number" ? host.cfg.connect_timeout_ms : undefined,
      firstByteTimeoutMs: typeof host.cfg.first_byte_timeout_ms === "number" ? host.cfg.first_byte_timeout_ms : undefined,
      totalTimeoutMs: typeof host.cfg.request_timeout_ms === "number" ? host.cfg.request_timeout_ms : undefined,
    });
    if (response.status < 200 || response.status >= 300) {
      const text = await readResponseText(response.body);
      throw new HttpStatusError(
        response.status,
        text,
        retryAfterFromHeaders(response.headers),
      );
    }
    const contentType = response.headers["content-type"] ?? "";
    const wantsStream =
      options.streamReader &&
      (contentType.includes("event-stream") ||
        (options.stream !== false && !contentType.includes("json")));
    if (wantsStream && options.streamReader) {
      watch = new StallWatch(() => requestController.abort(), stallTimeoutMs(host));
      watch.start();
      const lines = iterSseFromStream(response.body, watch);
      try {
        return await options.streamReader(lines);
      } catch (error) {
        if (watch.fired && !(error instanceof StreamFailure) && !(error instanceof HttpStatusError)) {
          throw watch.error();
        }
        throw error;
      } finally {
        watch.stop();
      }
    }
    const text = await readResponseText(response.body);
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new StreamInterrupted(
        `the API returned a response that could not be parsed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    wrapTransportError(error, host);
  } finally {
    if (host.signal) host.signal.removeEventListener("abort", onHostAbort);
    watch?.stop();
    try {
      response?.abort();
    } catch {
      // Ignore.
    }
  }
}

export function deepCopy<T>(value: T): T {
  return jsonClone(value);
}
