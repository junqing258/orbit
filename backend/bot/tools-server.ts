import Fastify, {
  type FastifyInstance,
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { AddressInfo } from "node:net";

import { isPlainObject } from "../util";
import {
  mcpTools,
  validateArguments,
} from "./tools-spec";
import type { ToolScope } from "./tool-types";
import { mapErr } from "./runtime";

export type {
  BotTarget,
  QueuedToolMessage,
  ToolScope,
} from "./tool-types";

export {
  clearDeletedSession,
  drainMessages,
  executeOrbitTool,
  executeTool,
  finishDeletion,
  sendOrQueue,
  serviceOf,
  SessionToolService,
  submitTaskReport,
  takeDeletion,
  toolServerInternals,
} from "./session-tool-service";

type ToolExecutor = (
  scope: ToolScope,
  name: string,
  args: unknown,
) => Promise<unknown>;

const MAX_BODY_BYTES = 1024 * 1024;

export class SessionToolServer {
  readonly address: string;
  readonly deletions = new Map<string, string>();
  readonly messages = new Map<string, unknown[]>();
  private readonly server: FastifyInstance;
  private closed = false;

  constructor(
    server: FastifyInstance,
    address: string,
    readonly scopes: Map<string, ToolScope> = new Map(),
  ) {
    this.server = server;
    this.address = address;
  }

  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    void this.server.close();
  }

  async deletionPending(sessionId: string): Promise<boolean> {
    return this.deletions.has(sessionId);
  }
}

export interface StartTransportResult {
  server: SessionToolServer;
}

export async function startTransport(
  scopes: Map<string, ToolScope>,
  execute: ToolExecutor,
): Promise<SessionToolServer> {
  const server = Fastify({ bodyLimit: MAX_BODY_BYTES, forceCloseConnections: true });
  server.removeAllContentTypeParsers();
  server.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => {
    done(null, body);
  });
  server.addHook("onRequest", async (request, reply) => {
    if (request.headers.origin) return reply.code(403).send();
    if (request.method !== "POST") return reply.code(405).send();
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (!pathname.startsWith("/mcp/") || !scopes.has(pathname.slice(5))) {
      return reply.code(404).send();
    }
  });
  server.setErrorHandler<FastifyError>((error, _request, reply) => {
    reply.code(error.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? 413 : 500).send();
  });
  server.post("/mcp/*", (request, reply) => handleHttp(scopes, execute, request, reply));
  await server.listen({ port: 0, host: "127.0.0.1" });
  const bound = server.server.address() as AddressInfo;
  return new SessionToolServer(server, `http://127.0.0.1:${bound.port}/mcp`, scopes);
}

async function handleHttp(
  scopes: Map<string, ToolScope>,
  execute: ToolExecutor,
  request: FastifyRequest,
  response: FastifyReply,
): Promise<void> {
  const pathname = new URL(request.url, "http://localhost").pathname;
  const scope = scopes.get(pathname.slice("/mcp/".length));
  if (!scope) {
    response.code(404).send();
    return;
  }
  const body = typeof request.body === "string" ? request.body : "";
  let message: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body);
    if (!isPlainObject(parsed)) throw new Error("not an object");
    message = parsed;
  } catch {
    response.code(400).send();
    return;
  }
  if (message.id === undefined) {
    response.code(202).send();
    return;
  }
  const id = message.id;
  const method = typeof message.method === "string" ? message.method : "";
  let result: unknown;
  let error: unknown = null;
  if (method === "initialize") {
    const params = isPlainObject(message.params) ? message.params : {};
    result = {
      protocolVersion:
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "orbit_sessions", version: "0.0.1" },
    };
  } else if (method === "ping") {
    result = {};
  } else if (method === "tools/list") {
    result = { tools: mcpTools(scope) };
  } else if (method === "tools/call") {
    const params = isPlainObject(message.params) ? message.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args = params.arguments ?? {};
    try {
      validateArguments(name, args);
      const value = await execute(scope, name, args);
      result = { content: [{ type: "text", text: JSON.stringify(value) }], isError: false };
    } catch (toolError) {
      result = {
        content: [{ type: "text", text: mapErr(toolError) }],
        isError: true,
      };
    }
  } else {
    error = { code: -32601, message: "Method not found" };
  }
  response.code(200).type("application/json").send(
    JSON.stringify(
      error
        ? { jsonrpc: "2.0", id, error }
        : { jsonrpc: "2.0", id, result },
    ),
  );
}
