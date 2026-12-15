/**
 * Programmable local mock for OpenAI Responses, OpenAI Chat Completions and
 * Anthropic Messages. Used by kernel contract tests.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  rawBody: string;
}

interface ToolInfo {
  call_id: string;
  name: string;
  arguments: string;
}

interface ParsedRequest {
  format: "openai-responses" | "openai-chat" | "anthropic";
  stream: boolean;
  model: string;
  userText: string;
  marker: string;
  toolResult: string | null;
  inputItems: number;
  messageCount: number;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && typeof part === "object") {
      const record = part as Record<string, unknown>;
      if (typeof record.text === "string") out += record.text;
      if (typeof record.content === "string") out += record.content;
    }
  }
  return out;
}

function parseRequest(path: string, body: Record<string, unknown>): ParsedRequest {
  const format: ParsedRequest["format"] = path.includes("/messages")
    ? "anthropic"
    : path.includes("/chat/completions") || path.includes("/chat")
      ? "openai-chat"
      : "openai-responses";
  const stream = body.stream !== false;
  const model = typeof body.model === "string" ? body.model : "mock-model";
  let userText = "";
  let toolResult: string | null = null;
  let inputItems = 0;
  let messageCount = 0;
  if (format === "openai-responses") {
    const input = body.input;
    if (typeof input === "string") {
      userText = input;
      inputItems = 1;
    } else if (Array.isArray(input)) {
      inputItems = input.length;
      let pendingCall: string | null = null;
      for (const item of input) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        if (record.role === "user") {
          const text =
            contentText(record.content) ||
            (typeof record.content === "string" ? record.content : "");
          if (text) userText = text;
          messageCount += 1;
          pendingCall = null;
          toolResult = null;
        } else if (record.type === "function_call_output") {
          if (pendingCall === null || record.call_id === pendingCall) {
            toolResult =
              typeof record.output === "string"
                ? record.output
                : JSON.stringify(record.output);
          }
        } else if (record.type === "function_call") {
          pendingCall = typeof record.call_id === "string" ? record.call_id : "";
          toolResult = null;
        } else if (record.role === "assistant") {
          messageCount += 1;
          if (typeof record.type === "string" && record.type !== "function_call") {
            pendingCall = null;
            toolResult = null;
          }
        }
      }
    }
  } else if (format === "openai-chat") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    messageCount = messages.length;
    inputItems = messages.length;
    let pendingIds: string[] | null = null;
    for (const raw of messages) {
      if (!raw || typeof raw !== "object") continue;
      const message = raw as Record<string, unknown>;
      if (message.role === "user") {
        const text =
          contentText(message.content) ||
          (typeof message.content === "string" ? message.content : "");
        if (text) userText = text;
      } else if (message.role === "tool") {
        const id = String(message.tool_call_id ?? "");
        if (!pendingIds || pendingIds.includes(id)) {
          toolResult = contentText(message.content) || String(message.content ?? "");
        }
      } else if (message.role === "assistant") {
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (calls.length > 0) {
          pendingIds = calls.map((call) =>
            String((call as Record<string, unknown>).id ?? ""),
          );
          toolResult = null;
        } else {
          pendingIds = null;
          toolResult = null;
        }
      }
    }
  } else {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    messageCount = messages.length;
    inputItems = messages.length;
    let pendingIds: string[] | null = null;
    for (const raw of messages) {
      if (!raw || typeof raw !== "object") continue;
      const message = raw as Record<string, unknown>;
      if (message.role === "assistant") {
        const blocks = Array.isArray(message.content) ? message.content : [];
        const toolUseIds = blocks
          .filter(
            (block): block is Record<string, unknown> =>
              Boolean(block) &&
              typeof block === "object" &&
              (block as Record<string, unknown>).type === "tool_use",
          )
          .map((block) => String(block.id ?? ""));
        if (toolUseIds.length > 0) {
          pendingIds = toolUseIds;
          toolResult = null;
        } else {
          pendingIds = null;
          toolResult = null;
        }
        continue;
      }
      if (message.role === "user") {
        const blocks = Array.isArray(message.content) ? message.content : [];
        let text = typeof message.content === "string" ? message.content : "";
        let foundToolResult: string | null = null;
        for (const rawBlock of blocks) {
          if (!rawBlock || typeof rawBlock !== "object") continue;
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "tool_result") {
            const id = String(block.tool_use_id ?? "");
            if (!pendingIds || pendingIds.includes(id)) {
              foundToolResult =
                typeof block.content === "string"
                  ? block.content
                  : contentText(block.content);
            }
          } else if (block.type === "text" && typeof block.text === "string") {
            text += block.text;
          }
        }
        if (text) userText = text;
        if (foundToolResult !== null) toolResult = foundToolResult;
      }
    }
  }
  const markerMatch = userText.match(
    /\[(REPLY|MARKDOWN|SLOW|DELAY|APPROVAL|TOOL|ENV|REASONING|ONE_MODEL_TURN|RETRY_500|RATE_LIMIT|STREAM_FAIL|CRASH_ONCE|STALL|OVERFLOW_ONCE|EMPTY_ONCE|HALF_UTF8|ORBIT_TOOL|WEB_SEARCH)\]/u,
  );
  return {
    format,
    stream,
    model,
    userText,
    marker: markerMatch ? markerMatch[1] : "",
    toolResult,
    inputItems,
    messageCount,
  };
}

function markerPayload(text: string, marker: string): string {
  const index = text.indexOf(`[${marker}]`);
  if (index < 0) return "";
  return text.slice(index + marker.length + 2).trim();
}

export interface MockLlmOptions {
  delayMs?: number;
  port?: number;
  host?: string;
  /** Override default reply text. */
  reply?: string;
  /** Status injected for the next request(s) or marker counts. */
  failNext?: Array<number | { status: number; body: string; headers?: Record<string, string> }>;
}

export class MockLlmServer {
  private server: http.Server;
  readonly requests: RecordedRequest[] = [];
  readonly markerCounts = new Map<string, number>();
  failNext: Array<number | { status: number; body: string; headers?: Record<string, string> }>;
  delayMs: number;
  replyOverride: string | null = null;
  private port = 0;
  private sockets = new Set<import("node:net").Socket>();

  constructor(options: MockLlmOptions = {}) {
    this.delayMs = options.delayMs ?? 20;
    this.failNext = [...(options.failNext ?? [])];
    this.server = http.createServer((request, response) => {
      request.on("error", () => {});
      response.on("error", () => {});
      void this.handle(request, response).catch(() => {
        if (!response.writableEnded) {
          try {
            response.destroy();
          } catch {
            // Ignore.
          }
        }
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.url;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get baseUrl(): string {
    return `${this.url}/v1`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private nextMarkerCount(key: string): number {
    const current = this.markerCounts.get(key) ?? 0;
    this.markerCounts.set(key, current + 1);
    return current;
  }

  private async readBody(request: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    const path = request.url ?? "/";
    if (request.method === "GET" && path.endsWith("/models")) {
      const payload = {
        object: "list",
        data: [
          { id: "mock-model", object: "model", display_name: "Mock Model", context_window: 128000 },
          { id: "mock-model-2", object: "model", display_name: "Mock Model 2" },
        ],
        has_more: false,
        last_id: "mock-model-2",
      };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(payload));
      return;
    }
    const rawBody = await this.readBody(request);
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      body = {};
    }
    this.requests.push({
      method: request.method ?? "POST",
      path,
      headers: { ...request.headers },
      body,
      rawBody,
    });

    if (this.failNext.length > 0) {
      const failure = this.failNext.shift()!;
      if (typeof failure === "number") {
        response.writeHead(failure, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { code: "injected", message: `HTTP ${failure}` } }));
      } else {
        response.writeHead(failure.status, {
          "Content-Type": "application/json",
          ...(failure.headers ?? {}),
        });
        response.end(failure.body);
      }
      return;
    }

    const parsed = parseRequest(path, body);
    const marker = parsed.marker;
    const markerCount = marker ? this.nextMarkerCount(marker) : 0;

    if (marker === "RETRY_500" && markerCount === 0) {
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "internal_error", message: "try again" } }));
      return;
    }
    if (marker === "RATE_LIMIT" && markerCount === 0) {
      response.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": "0",
      });
      response.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }));
      return;
    }
    if (marker === "OVERFLOW_ONCE" && markerCount === 0) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: { code: "context_length_exceeded", message: "context length exceeded" },
        }),
      );
      return;
    }
    if (marker === "STALL") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const timer = setInterval(() => {
        if (response.writableEnded) return;
        response.write(': keepalive\n\n');
        if (parsed.format === "openai-responses") {
          response.write('data: {"type":"ping"}\n\n');
        } else if (parsed.format === "anthropic") {
          response.write('event: ping\ndata: {"type":"ping"}\n\n');
        } else {
          response.write('data: {"choices":[{"delta":{}}]}\n\n');
        }
      }, 50);
      const stop = () => {
        clearInterval(timer);
        this.sockets.forEach((socket) => {
          if (socket.destroyed) return;
        });
      };
      response.on("close", stop);
      response.on("error", stop);
      return;
    }
    if (marker === "CRASH_ONCE" && markerCount === 0) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (parsed.format === "openai-responses") {
        response.write(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial " })}\n\n`,
        );
      } else if (parsed.format === "openai-chat") {
        response.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial " } }] })}\n\n`,
        );
      } else {
        response.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        );
        response.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial " } })}\n\n`,
        );
      }
      setTimeout(() => response.socket?.destroy(), 10);
      return;
    }

    const isSummary = parsed.userText.includes("<conversation>");
    let text = isSummary
      ? "## Goal\nCompacted summary"
      : this.replyOverride ??
      (marker === "REPLY"
        ? markerPayload(parsed.userText, "REPLY")
        : marker === "MARKDOWN"
          ? "## 诊断结果\n\nOrbit 架构运行正常。\n\n```ts\nconst orbit_ready = true;\n```\n"
          : marker === "REASONING"
            ? "finished reasoning reply"
            : "Hello from mock LLM!");
    const wantsReasoning = marker === "REASONING";
    let reasoning = wantsReasoning ? "thinking about the request" : "";
    if (marker === "EMPTY_ONCE" && markerCount === 0) {
      text = "";
    }
    let tool: ToolInfo | null = null;
    const toolCommand = markerPayload(parsed.userText, "TOOL");
    if (parsed.toolResult !== null) {
      text =
        marker === "APPROVAL"
          ? parsed.toolResult.toLowerCase().includes("declined")
            ? "approval=decline"
            : "approval=accept"
          : marker === "ENV"
            ? parsed.toolResult
            : marker === "TOOL"
              ? `done:${parsed.toolResult}`
              : marker === "ORBIT_TOOL"
                ? `orbit:${parsed.toolResult}`
                : marker === "WEB_SEARCH"
                  ? `websearch:${parsed.toolResult}`
                  : `tool-result:${parsed.toolResult}`;
    } else if (marker === "TOOL" || marker === "APPROVAL" || marker === "ENV") {
      const command =
        marker === "TOOL"
          ? toolCommand || "echo tool-ok"
          : marker === "APPROVAL"
            ? "touch /orbit-e2e-approval/ok"
            : "env";
      tool = {
        call_id: `call_${this.requests.length}`,
        name: "bash",
        arguments: JSON.stringify({
          command,
          description:
            marker === "ENV"
              ? "Inspect environment"
              : "Run a mock shell command",
        }),
      };
      text = "";
    } else if (marker === "ORBIT_TOOL") {
      tool = {
        call_id: `call_${this.requests.length}`,
        name: "orbit_list_sessions",
        arguments: "{}",
      };
      text = "";
    } else if (marker === "WEB_SEARCH") {
      const query = markerPayload(parsed.userText, "WEB_SEARCH") || "orbit";
      tool = {
        call_id: `call_${this.requests.length}`,
        name: "web_search",
        arguments: JSON.stringify({ query, max_results: 2 }),
      };
      text = "";
    }

    if (marker === "DELAY") {
      await this.delay(1500);
    }
    const chunks: Array<{ text?: string; reasoning?: string; delayMs?: number }> =
      marker === "SLOW"
        ? Array.from({ length: 40 }, (_, index) => ({ text: `chunk-${index} `, delayMs: 25 }))
        : marker === "HALF_UTF8"
          ? [{ text: "你好" }]
          : text
            ? [{ text }]
            : [];

    if (!parsed.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(this.nonStreamResponse(parsed, text, reasoning, tool)));
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    try {
      if (parsed.format === "openai-responses") {
        await this.streamResponses(request, response, parsed, chunks, reasoning, tool);
      } else if (parsed.format === "openai-chat") {
        await this.streamChat(request, response, parsed, chunks, reasoning, tool);
      } else {
        await this.streamAnthropic(request, response, parsed, chunks, reasoning, tool);
      }
      if (!response.writableEnded) response.end();
    } catch {
      try {
        response.destroy();
      } catch {
        // Ignore.
      }
    }
  }

  private usage(parsed: ParsedRequest, text: string) {
    const inputTokens = 10 + Math.floor(parsed.inputItems * 5);
    const outputTokens = 5 + Math.ceil(text.length / 4);
    return {
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: 2 },
    };
  }

  private nonStreamResponse(
    parsed: ParsedRequest,
    text: string,
    reasoning: string,
    tool: ToolInfo | null,
  ): unknown {
    const usage = this.usage(parsed, text);
    if (parsed.format === "openai-responses") {
      const output: unknown[] = [];
      if (reasoning) {
        output.push({
          id: "rs_1",
          type: "reasoning",
          summary: [{ type: "summary_text", text: reasoning }],
          encrypted_content: "encrypted-mock",
        });
      }
      if (text || !tool) {
        output.push({
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      if (tool) {
        output.push({
          id: "fc_1",
          type: "function_call",
          call_id: tool.call_id,
          name: tool.name,
          arguments: tool.arguments,
        });
      }
      return {
        id: "resp_mock",
        object: "response",
        status: "completed",
        model: parsed.model,
        output,
        usage,
      };
    }
    if (parsed.format === "openai-chat") {
      const message: Record<string, unknown> = {
        role: "assistant",
        content: text || null,
      };
      if (reasoning) message.reasoning_content = reasoning;
      if (tool) {
        message.tool_calls = [
          {
            id: tool.call_id,
            type: "function",
            function: { name: tool.name, arguments: tool.arguments },
          },
        ];
      }
      return {
        id: "chatcmpl_mock",
        object: "chat.completion",
        model: parsed.model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: tool ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: usage.input_tokens,
          completion_tokens: usage.output_tokens,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      };
    }
    const content: unknown[] = [];
    if (reasoning) {
      content.push({ type: "thinking", thinking: reasoning, signature: "sig-mock" });
    }
    if (text || !tool) content.push({ type: "text", text });
    if (tool) {
      content.push({
        type: "tool_use",
        id: tool.call_id,
        name: tool.name,
        input: JSON.parse(tool.arguments),
      });
    }
    return {
      id: "msg_mock",
      type: "message",
      role: "assistant",
      model: parsed.model,
      content,
      stop_reason: tool ? "tool_use" : "end_turn",
      usage: {
        input_tokens: usage.input_tokens - 4,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 0,
        output_tokens: usage.output_tokens,
      },
    };
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async streamResponses(
    _request: http.IncomingMessage,
    response: http.ServerResponse,
    parsed: ParsedRequest,
    chunks: Array<{ text?: string; reasoning?: string; delayMs?: number }>,
    reasoning: string,
    tool: ToolInfo | null,
  ): Promise<void> {
    const writeEvent = (kind: string, data: Record<string, unknown>) => {
      if (response.destroyed || response.writableEnded) return;
      response.write(`event: ${kind}\ndata: ${JSON.stringify({ type: kind, ...data })}\n\n`);
    };
    writeEvent("response.created", { response: { id: "resp_mock", model: parsed.model } });
    const output: unknown[] = [];
    let index = 0;
    if (reasoning) {
      writeEvent("response.reasoning_summary_part.added", {});
      writeEvent("response.reasoning_summary_text.delta", { delta: reasoning });
      writeEvent("response.reasoning_summary_part.done", {});
      const item = {
        id: "rs_1",
        type: "reasoning",
        summary: [{ type: "summary_text", text: reasoning }],
        encrypted_content: "encrypted-mock",
      };
      output.push(item);
      writeEvent("response.output_item.done", { output_index: index, item });
      index += 1;
    }
    let fullText = "";
    if (chunks.length > 0) {
      if (parsed.marker === "HALF_UTF8") {
        const payload = Buffer.from(
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "你好" })}\n\n`,
          "utf8",
        );
        const textStart = payload.indexOf(Buffer.from("你好", "utf8"));
        const split = textStart + 1;
        response.write(payload.subarray(0, split));
        await this.delay(10);
        response.write(payload.subarray(split));
      } else {
        for (const chunk of chunks) {
          if (response.destroyed) return;
          if (chunk.delayMs) await this.delay(chunk.delayMs);
          else if (this.delayMs > 0) await this.delay(Math.min(this.delayMs, 100));
          if (chunk.text) {
            fullText += chunk.text;
            writeEvent("response.output_text.delta", { delta: chunk.text });
          }
          if (chunk.reasoning) {
            writeEvent("response.reasoning_summary_text.delta", { delta: chunk.reasoning });
          }
        }
      }
    }
    if (parsed.marker === "HALF_UTF8") {
      fullText = "你好";
    }
    if (parsed.marker === "STREAM_FAIL") {
      const count = this.nextMarkerCount("STREAM_FAIL_FAILURE");
      if (count === 0) {
        writeEvent("response.failed", {
          response: { error: { code: "server_error", message: "stream failed" } },
        });
        return;
      }
    }
    if (fullText || !tool) {
      const item = {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: fullText }],
      };
      output.push(item);
      writeEvent("response.output_item.done", { output_index: index, item });
      index += 1;
    }
    if (tool) {
      const item = {
        id: "fc_1",
        type: "function_call",
        call_id: tool.call_id,
        name: tool.name,
        arguments: tool.arguments,
      };
      output.push(item);
      writeEvent("response.output_item.done", { output_index: index, item });
    }
    writeEvent("response.completed", {
      response: {
        id: "resp_mock",
        object: "response",
        status: "completed",
        model: parsed.model,
        output,
        usage: this.usage(parsed, fullText),
      },
    });
  }

  private async streamChat(
    _request: http.IncomingMessage,
    response: http.ServerResponse,
    parsed: ParsedRequest,
    chunks: Array<{ text?: string; reasoning?: string; delayMs?: number }>,
    reasoning: string,
    tool: ToolInfo | null,
  ): Promise<void> {
    const writeChunk = (payload: Record<string, unknown>) => {
      if (response.destroyed || response.writableEnded) return;
      response.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    writeChunk({ id: "chatcmpl_mock", model: parsed.model, choices: [{ index: 0, delta: { role: "assistant" } }] });
    if (reasoning) {
      writeChunk({
        id: "chatcmpl_mock",
        model: parsed.model,
        choices: [{ index: 0, delta: { reasoning_content: reasoning } }],
      });
    }
    let fullText = "";
    for (const chunk of chunks) {
      if (response.destroyed) return;
      if (chunk.delayMs) await this.delay(chunk.delayMs);
      else if (this.delayMs > 0) await this.delay(Math.min(this.delayMs, 100));
      if (chunk.text) {
        fullText += chunk.text;
        writeChunk({
          id: "chatcmpl_mock",
          model: parsed.model,
          choices: [{ index: 0, delta: { content: chunk.text } }],
        });
      }
    }
    if (parsed.marker === "STREAM_FAIL") {
      const count = this.nextMarkerCount("STREAM_FAIL_FAILURE");
      if (count === 0) {
        writeChunk({ error: { code: "server_error", message: "stream failed" } });
        return;
      }
    }
    if (tool) {
      writeChunk({
        id: "chatcmpl_mock",
        model: parsed.model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: tool.call_id,
                  type: "function",
                  function: { name: tool.name, arguments: tool.arguments },
                },
              ],
            },
          },
        ],
      });
    }
    writeChunk({
      id: "chatcmpl_mock",
      model: parsed.model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: tool ? "tool_calls" : "stop",
        },
      ],
    });
    const usage = this.usage(parsed, fullText);
    writeChunk({
      id: "chatcmpl_mock",
      model: parsed.model,
      choices: [],
      usage: {
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    });
    if (!response.writableEnded) response.write("data: [DONE]\n\n");
  }

  private async streamAnthropic(
    _request: http.IncomingMessage,
    response: http.ServerResponse,
    parsed: ParsedRequest,
    chunks: Array<{ text?: string; reasoning?: string; delayMs?: number }>,
    reasoning: string,
    tool: ToolInfo | null,
  ): Promise<void> {
    const writeEvent = (kind: string, data: Record<string, unknown>) => {
      if (response.destroyed || response.writableEnded) return;
      response.write(`event: ${kind}\ndata: ${JSON.stringify({ type: kind, ...data })}\n\n`);
    };
    writeEvent("message_start", {
      message: {
        id: "msg_mock",
        type: "message",
        role: "assistant",
        model: parsed.model,
        content: [],
        usage: { input_tokens: 8, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 },
      },
    });
    let blockIndex = 0;
    if (reasoning) {
      writeEvent("content_block_start", {
        index: blockIndex,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      writeEvent("content_block_delta", {
        index: blockIndex,
        delta: { type: "thinking_delta", thinking: reasoning },
      });
      writeEvent("content_block_delta", {
        index: blockIndex,
        delta: { type: "signature_delta", signature: "sig-mock" },
      });
      writeEvent("content_block_stop", { index: blockIndex });
      blockIndex += 1;
    }
    let fullText = "";
    if (chunks.length > 0 || !tool) {
      writeEvent("content_block_start", {
        index: blockIndex,
        content_block: { type: "text", text: "" },
      });
      for (const chunk of chunks) {
        if (response.destroyed) return;
        if (chunk.delayMs) await this.delay(chunk.delayMs);
        else if (this.delayMs > 0) await this.delay(Math.min(this.delayMs, 100));
        if (chunk.text) {
          fullText += chunk.text;
          writeEvent("content_block_delta", {
            index: blockIndex,
            delta: { type: "text_delta", text: chunk.text },
          });
        }
      }
      writeEvent("content_block_stop", { index: blockIndex });
      blockIndex += 1;
    }
    if (parsed.marker === "STREAM_FAIL") {
      const count = this.nextMarkerCount("STREAM_FAIL_FAILURE");
      if (count === 0) {
        writeEvent("error", { error: { type: "api_error", message: "stream failed" } });
        return;
      }
    }
    if (tool) {
      writeEvent("content_block_start", {
        index: blockIndex,
        content_block: { type: "tool_use", id: tool.call_id, name: tool.name, input: {} },
      });
      const args = tool.arguments;
      writeEvent("content_block_delta", {
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: args.slice(0, Math.ceil(args.length / 2)) },
      });
      writeEvent("content_block_delta", {
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: args.slice(Math.ceil(args.length / 2)) },
      });
      writeEvent("content_block_stop", { index: blockIndex });
    }
    const usage = this.usage(parsed, fullText);
    writeEvent("message_delta", {
      delta: { stop_reason: tool ? "tool_use" : "end_turn" },
      usage: { output_tokens: usage.output_tokens },
    });
    writeEvent("message_stop", {});
  }
}

export async function startMockLlm(
  options: MockLlmOptions = {},
): Promise<MockLlmServer> {
  const server = new MockLlmServer(options);
  await server.start();
  return server;
}

export const mockLlmInternals = {
  parseRequest,
  markerPayload,
};
