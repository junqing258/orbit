import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { ApprovalGate } from "./tools/approval-gate";
import { ToolRegistry } from "./tools/registry";
import {
  parseWebSearchArguments,
  searchWeb,
  serializeWebSearchPayload,
  webSearchMaxQueryChars,
  webSearchToolSpec,
} from "./tools/web-search";

const roots: string[] = [];
const servers: SearchServer[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

interface SearchRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface SearchResponse {
  status?: number;
  body: unknown;
  delayMs?: number;
}

interface SearchServer {
  url: string;
  requests: SearchRequest[];
  close(): Promise<void>;
}

async function startSearchServer(
  respond: (request: SearchRequest) => SearchResponse,
): Promise<SearchServer> {
  const requests: SearchRequest[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const recorded: SearchRequest = {
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: { ...request.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      const reply = respond(recorded);
      if (reply.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      }
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
      response.end(
        typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const handle: SearchServer = {
    url: `http://127.0.0.1:${port}/search`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(handle);
  return handle;
}

function makeRegistry(
  root: string,
  extras: Partial<ConstructorParameters<typeof ToolRegistry>[0]> = {},
): ToolRegistry {
  const gate = new ApprovalGate(() => {});
  return new ToolRegistry({
    sessionId: "s",
    runtimeId: "rt",
    taskId: "t",
    cwd: root,
    sandboxMode: "workspace-write",
    approvalPolicy: "on-request",
    writableRoots: [root],
    deniedWriteRoots: [],
    networkAccess: false,
    envOverrides: {},
    shellEnvironmentPolicy: null,
    outputDir: path.join(root, "out"),
    turn: 1,
    signal: new AbortController().signal,
    approvalGate: gate,
    ...extras,
  });
}

const callbacks = { onStart() {}, onOutput() {}, onEnd() {} };

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("web_search tool", () => {
  it("declares a bounded query/max_results schema and validates arguments", () => {
    const spec = webSearchToolSpec();
    expect(spec.name).toBe("web_search");
    expect(spec.parameters.required).toEqual(["query"]);
    const properties = spec.parameters.properties as Record<string, Record<string, unknown>>;
    expect(properties.max_results.maximum).toBe(10);
    expect(parseWebSearchArguments({ query: "  orbit  " }, 5)).toEqual({
      query: "orbit",
      maxResults: 5,
    });
    expect(parseWebSearchArguments({ query: "x", max_results: "3" }, 5)).toEqual({
      query: "x",
      maxResults: 3,
    });
    expect(parseWebSearchArguments({ query: "" })).toHaveProperty("error");
    expect(parseWebSearchArguments({ query: "x", max_results: 99 })).toHaveProperty("error");
    expect(parseWebSearchArguments({ query: "x", max_results: 1.5 })).toHaveProperty("error");
  });

  it("sends a Tavily request with Bearer auth and normalizes results", async () => {
    const server = await startSearchServer(() => ({
      body: {
        results: [
          {
            title: "Orbit",
            url: "https://example.com/orbit",
            content: "A coding   agent\nfor teams",
            published_date: "2026-01-01",
          },
          { title: "Second", url: "https://example.com/2", content: "two" },
          { title: "Third", url: "https://example.com/3", content: "three" },
        ],
      },
    }));
    const payload = await searchWeb(
      "orbit agent",
      2,
      { apiKey: "tvly-secret", endpoint: server.url, timeoutMs: 2000 },
      new AbortController().signal,
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].method).toBe("POST");
    expect(server.requests[0].headers.authorization).toBe("Bearer tvly-secret");
    const body = JSON.parse(server.requests[0].body) as Record<string, unknown>;
    expect(body).toMatchObject({
      query: "orbit agent",
      max_results: 2,
      search_depth: "basic",
      include_answer: false,
    });
    expect(body.api_key).toBeUndefined();
    expect(payload.provider).toBe("tavily");
    expect(payload.results).toHaveLength(2);
    expect(payload.results[0]).toEqual({
      title: "Orbit",
      url: "https://example.com/orbit",
      snippet: "A coding agent for teams",
      publishedAt: "2026-01-01",
    });
  });

  it("sends a DeepSeek Search API request and normalizes summary/date", async () => {
    const server = await startSearchServer(() => ({
      body: {
        results: [
          {
            title: "DeepSeek V4",
            url: "https://example.com/v4",
            snippet: "short display text",
            summary: "long model summary",
            content: "",
            date: "2026-06-01T00:00:00+00:00",
            rerank_score: 2.4,
            authority: 3,
          },
          {
            title: "Snippet only",
            url: "https://example.com/snippet",
            snippet: "only snippet",
            summary: "",
            date: null,
          },
        ],
      },
    }));
    const payload = await searchWeb(
      "deepseek v4",
      2,
      {
        apiKey: "sk-deepseek",
        provider: "deepseek",
        endpoint: server.url,
        timeoutMs: 2000,
      },
      new AbortController().signal,
    );
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].headers.authorization).toBe("Bearer sk-deepseek");
    expect(JSON.parse(server.requests[0].body)).toEqual({
      query: "deepseek v4",
      count: 2,
      need_content: false,
    });
    expect(payload).toMatchObject({ query: "deepseek v4", provider: "deepseek" });
    expect(payload.results).toEqual([
      {
        title: "DeepSeek V4",
        url: "https://example.com/v4",
        snippet: "long model summary",
        publishedAt: "2026-06-01T00:00:00+00:00",
      },
      {
        title: "Snippet only",
        url: "https://example.com/snippet",
        snippet: "only snippet",
      },
    ]);
  });

  it("enforces the DeepSeek query length limit and surfaces API errors", async () => {
    const longQuery = "x".repeat(129);
    expect(
      parseWebSearchArguments(
        { query: longQuery },
        5,
        webSearchMaxQueryChars("deepseek"),
      ),
    ).toHaveProperty("error");
    expect(parseWebSearchArguments({ query: longQuery })).not.toHaveProperty("error");

    const root = tempDir("orbit-websearch-deepseek-");
    const failing = await startSearchServer(() => ({
      status: 400,
      body: { error: { message: "query too long" } },
    }));
    const registry = makeRegistry(root, {
      webSearch: {
        apiKey: "sk-deepseek",
        provider: "deepseek",
        endpoint: failing.url,
        maxResults: 2,
        timeoutMs: 2000,
      },
    });
    const tooLong = await registry.execute(
      "web_search",
      { query: longQuery },
      callbacks,
      1,
    );
    expect(tooLong.isError).toBe(true);
    expect(tooLong.output).toContain("128");
    expect(failing.requests).toHaveLength(0);
    const apiError = await registry.execute(
      "web_search",
      { query: "deepseek" },
      callbacks,
      2,
    );
    expect(apiError.isError).toBe(true);
    expect(apiError.output).toContain("query too long");
  });

  it("registers and executes through ToolRegistry, including validation errors", async () => {
    const root = tempDir("orbit-websearch-registry-");
    const server = await startSearchServer(() => ({
      body: {
        results: [
          { title: "Orbit", url: "https://example.com/orbit", content: "Agent workspace" },
        ],
      },
    }));
    const registry = makeRegistry(root, {
      webSearch: {
        apiKey: "tvly-secret",
        endpoint: server.url,
        maxResults: 2,
        timeoutMs: 2000,
      },
    });
    expect(registry.specs().map((spec) => spec.name)).toEqual(["bash", "web_search"]);
    const result = await registry.execute(
      "web_search",
      { query: "orbit", max_results: 1 },
      callbacks,
      1,
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toMatchObject({
      query: "orbit",
      provider: "tavily",
      results: [{ title: "Orbit", url: "https://example.com/orbit" }],
    });
    const invalid = await registry.execute("web_search", { query: "" }, callbacks, 2);
    expect(invalid.isError).toBe(true);
    expect(invalid.output).toContain("query");
    expect(server.requests).toHaveLength(1);

    const plain = makeRegistry(root);
    expect(plain.specs().map((spec) => spec.name)).toEqual(["bash"]);
    const unavailable = await plain.execute("web_search", { query: "x" }, callbacks, 1);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.output).toContain("not available");
  });

  it("returns provider errors without leaking the API key and handles timeouts", async () => {
    const root = tempDir("orbit-websearch-errors-");
    const failing = await startSearchServer(() => ({
      status: 401,
      body: { detail: { error: "Invalid API key" } },
    }));
    const registry = makeRegistry(root, {
      webSearch: { apiKey: "tvly-super-secret", endpoint: failing.url, timeoutMs: 2000 },
    });
    const failed = await registry.execute("web_search", { query: "orbit" }, callbacks, 1);
    expect(failed.isError).toBe(true);
    expect(failed.output).toContain("HTTP 401");
    expect(failed.output).toContain("Invalid API key");
    expect(failed.output).not.toContain("tvly-super-secret");

    const slow = await startSearchServer(() => ({ body: { results: [] }, delayMs: 500 }));
    const slowRegistry = makeRegistry(root, {
      webSearch: { apiKey: "tvly-test", endpoint: slow.url, timeoutMs: 50 },
    });
    const timedOut = await slowRegistry.execute("web_search", { query: "orbit" }, callbacks, 1);
    expect(timedOut.isError).toBe(true);
    expect(timedOut.output).toContain("timed out");
  });

  it("propagates cancellation as CancelledError", async () => {
    const root = tempDir("orbit-websearch-cancel-");
    const controller = new AbortController();
    controller.abort();
    const registry = makeRegistry(root, {
      signal: controller.signal,
      webSearch: {
        apiKey: "tvly-test",
        endpoint: "http://127.0.0.1:9/search",
        timeoutMs: 1000,
      },
    });
    await expect(
      registry.execute("web_search", { query: "orbit" }, callbacks, 1),
    ).rejects.toMatchObject({ name: "CancelledError" });
  });

  it("bounds serialized output size", () => {
    const payload = {
      query: "q",
      provider: "tavily" as const,
      results: Array.from({ length: 10 }, (_, index) => ({
        title: "t".repeat(300),
        url: `https://example.com/${index}`,
        snippet: "s".repeat(1200),
      })),
    };
    const output = serializeWebSearchPayload(payload, 5000);
    expect(output.length).toBeLessThanOrEqual(5000);
    expect(JSON.parse(output)).toMatchObject({ truncated: true });
  });
});
