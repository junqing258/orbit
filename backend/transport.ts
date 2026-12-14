import crypto from "node:crypto";
import fs from "node:fs";
import Fastify, {
  type FastifyInstance,
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";

import type { AppSettings, SessionStatus } from "./types";
import { defaultDbPath, parseJson, redactSecrets } from "./util";
import { AppState, type EventSink } from "./state";
import { dispatch } from "./commands";
import { spawnEventBridge } from "./events";
import { BotGateway } from "./bot/gateway";
import { spawnAutoConnectBots, spawnBotEventListener } from "./bot/service";
import { CredentialStore } from "./storage/credentials";
import { acquireDataDirLock, type DataDirLock } from "./storage/lock";
import { spawnCcswitchWatcher } from "./providers/watcher";
import { toServerConfig } from "./static/manager";

const WS_AUTH_TIMEOUT_MS = 5_000;
const EVENT_CAPACITY = 512;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface BackendConfig {
  port: number;
  token: string;
  allowedOrigins: string[];
  dataDir: string | null;
  testApi: boolean;
  desktopSidecar: boolean;
  fallbackCredentials: boolean;
}

interface EventEnvelope {
  event: string;
  payload: unknown;
  seq: number;
}

interface SocketConnection {
  socket: WebSocket;
  queue: EventEnvelope[];
  flushing: boolean;
  closed: boolean;
  flush(): void;
}

class DaemonEvents implements EventSink {
  sequence = 0;
  private readonly connections = new Set<SocketConnection>();
  /** Test-only: replay UI events emitted before the first client connected. */
  readonly replayEnabled: boolean;
  private replayBuffer: EventEnvelope[] = [];

  constructor(replayEnabled = false) {
    this.replayEnabled = replayEnabled;
  }

  takeReplayBuffer(): EventEnvelope[] {
    const buffer = this.replayBuffer;
    this.replayBuffer = [];
    return buffer;
  }

  emit(event: string, payload: unknown): void {
    const envelope: EventEnvelope = {
      event,
      payload,
      seq: this.sequence + 1,
    };
    this.sequence = envelope.seq;
    if (this.replayEnabled && this.connections.size === 0) {
      this.replayBuffer.push(envelope);
      if (this.replayBuffer.length > 256) this.replayBuffer.shift();
      return;
    }
    for (const connection of this.connections) {
      if (connection.queue.length >= EVENT_CAPACITY) {
        const missed = connection.queue.length;
        connection.queue = [
          {
            event: "stream:lagged",
            payload: { missed },
            seq: envelope.seq,
          },
        ];
      } else {
        connection.queue.push(envelope);
      }
      connection.flush();
    }
  }

  add(connection: SocketConnection): void {
    this.connections.add(connection);
  }

  remove(connection: SocketConnection): void {
    this.connections.delete(connection);
  }

  closeAll(): void {
    for (const connection of this.connections) {
      connection.closed = true;
      try {
        connection.socket.close(1001, "backend shutting down");
      } catch {
        // Already closed.
      }
    }
    this.connections.clear();
  }
}

export interface BackendHandle {
  url: string;
  token: string;
  port: number;
  dataDir: string;
  state: AppState;
  shutdown(): Promise<void>;
}

interface TestApi {
  commands: Array<{ cmd: string; args: unknown }>;
}

function validHost(header: string | undefined, port: number): boolean {
  if (!header) return false;
  const lower = header.toLowerCase();
  return (
    lower === `127.0.0.1:${port}` ||
    lower === `localhost:${port}`
  );
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export async function startBackend(config: BackendConfig): Promise<BackendHandle> {
  if (config.desktopSidecar) {
    if (config.port !== 0) throw new Error("桌面模式必须使用随机端口");
    if (config.token.trim().length === 0) {
      throw new Error("桌面模式缺少启动令牌");
    }
  }
  if (config.fallbackCredentials && !config.desktopSidecar) {
    throw new Error("临时凭据存储只用于桌面开发模式");
  }

  let dataDir: string;
  let dbPath: string;
  if (config.dataDir) {
    dataDir = config.dataDir;
    dbPath = path.join(dataDir, "orbit.db");
  } else {
    dbPath = OrbitDefaultDb();
    dataDir = path.dirname(dbPath);
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const lock: DataDirLock = await acquireDataDirLock(dataDir);

  const events = new DaemonEvents(
    config.testApi && !config.desktopSidecar,
  );
  const credentials = config.fallbackCredentials
    ? new CredentialStore({
        fallbackOnly: true,
        fallbackPath: path.join(dataDir, ".credentials.json"),
      })
    : new CredentialStore();
  let state: AppState;
  try {
    state = AppState.initialize({
      dbPath,
      sink: events,
      credentials,
    });
  } catch (error) {
    lock.release();
    throw error;
  }
  state.botGateway = new BotGateway();

  const app = Fastify({
    bodyLimit: MAX_BODY_BYTES,
    forceCloseConnections: true,
    exposeHeadRoutes: false,
  });
  const server = app.server;
  const testApi: TestApi | null = config.testApi && !config.desktopSidecar
    ? { commands: [] }
    : null;
  const allowedOrigins = new Set<string>();
  if (!config.desktopSidecar) {
    for (const origin of config.allowedOrigins) {
      const normalized = normalizeOrigin(origin);
      if (normalized) allowedOrigins.add(normalized);
    }
  }

  let port = 0;
  const token =
    config.token.trim().length > 0 ? config.token : randomToken();

  let shutdownStarted = false;
  const shutdown = async (): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    events.closeAll();
    // Close authenticated and unauthenticated sockets, then bound the handshake.
    for (const socket of socketRequests.clients) {
      socket.close(1001, "backend shutting down");
    }
    const deadline = setTimeout(() => {
      for (const socket of socketRequests.clients) socket.terminate();
    }, 2_000);
    deadline.unref();
    try {
      await Promise.all([
        new Promise<void>((resolve) => socketRequests.close(() => resolve())),
        app.close(),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    await state.shutdownBackgroundServices();
    state.db.close();
    lock.release();
  };

  const socketRequests = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/events") {
      socket.destroy();
      return;
    }
    if (!validHost(request.headers.host, port)) {
      socket.destroy();
      return;
    }
    const origin = request.headers.origin;
    if (origin !== undefined) {
      const normalized = normalizeOrigin(origin);
      if (!allowedOrigins.has(normalized)) {
        socket.destroy();
        return;
      }
    }
    socketRequests.handleUpgrade(request, socket, head, (webSocket) => {
      streamEvents(webSocket, events, token);
    });
  });

  const context: HttpContext = {
    state,
    events,
    token,
    get port() { return port; },
    allowedOrigins,
    testApi,
  };
  // Preserve the existing JSON-over-HTTP contract regardless of Content-Type.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, (_request, body, done) => {
    done(null, body);
  });
  app.addHook("onRequest", async (request, reply) => {
    authorizeHttp(request, reply, context);
  });
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const origin = request.headers.origin ?? null;
    const tooLarge = error.code === "FST_ERR_CTP_BODY_TOO_LARGE";
    sendError(reply, tooLarge ? 400 : 500,
      tooLarge ? "请求体过大" : redactSecrets(String(error)), origin);
  });
  registerHttpRoutes(app, context);

  try {
    await app.listen({ port: config.port, host: "127.0.0.1" });
    port = (server.address() as AddressInfo).port;
  } catch (error) {
    await app.close();
    state.db.close();
    lock.release();
    throw new Error(`无法监听 127.0.0.1:${config.port}: ${String(error)}`);
  }

  startBackgroundServices(state);

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    port,
    dataDir,
    state,
    shutdown,
  };
}

function OrbitDefaultDb(): string {
  return defaultDbPath();
}

function randomToken(): string {
  return crypto.randomUUID();
}

function startBackgroundServices(state: AppState): void {
  spawnEventBridge(state);
  spawnBotEventListener(state);
  spawnAutoConnectBots(state);

  const watcher = spawnCcswitchWatcher((loaded) => {
    state.ccswitchStatus = loaded.status;
    state.ccswitchRecords = loaded.records;
    try {
      const providers = state.allProviders();
      const defaultProviderId = state.effectiveDefaultProviderId();
      state.emit("provider:config_refreshed", {
        providers,
        ccswitchDetected: loaded.status.installed,
        defaultProviderId,
      });
    } catch (error) {
      console.warn(`provider refresh failed: ${String(error)}`);
    }
  });
  state.watcher = watcher;

  void (async () => {
    let settings: AppSettings;
    try {
      settings = state.db.loadSettings();
    } catch {
      return;
    }
    const status = await state.staticServer.applyConfig(
      toServerConfig(settings.staticServer),
    );
    state.emit("static_server:status_changed", status);
  })();
}

function streamEvents(
  socket: WebSocket,
  events: DaemonEvents,
  token: string,
): void {
  let authenticated = false;
  let connection: SocketConnection | null = null;
  const authTimer = setTimeout(() => {
    if (!authenticated) {
      try {
        socket.close(1008, "unauthorized");
      } catch {
        // Already closed.
      }
    }
  }, WS_AUTH_TIMEOUT_MS);

  const flush = (target: SocketConnection) => {
    if (target.flushing || target.closed) return;
    target.flushing = true;
    try {
      while (target.queue.length > 0 && !target.closed) {
        const envelope = target.queue.shift()!;
        if (socket.readyState !== 1) {
          target.closed = true;
          break;
        }
        socket.send(JSON.stringify(envelope));
      }
    } finally {
      target.flushing = false;
    }
  };

  socket.on("message", (data, isBinary) => {
    if (isBinary) return;
    if (!authenticated) {
      const parsed = parseJson<{ token?: unknown }>(data.toString());
      if (!parsed || parsed.token !== token) {
        try {
          socket.close(1008, "unauthorized");
        } catch {
          // Already closed.
        }
        return;
      }
      authenticated = true;
      clearTimeout(authTimer);
      connection = {
        socket,
        queue: [],
        flushing: false,
        closed: false,
        flush() {
          if (connection) flush(connection);
        },
      };
      events.add(connection);
      for (const replay of events.takeReplayBuffer()) {
        socket.send(JSON.stringify(replay));
      }
      const ready: EventEnvelope = {
        event: "stream:ready",
        payload: null,
        seq: events.sequence,
      };
      socket.send(JSON.stringify(ready));
      flush(connection);
      return;
    }
    // Startup frames after authentication are ignored.
  });
  socket.on("close", () => {
    clearTimeout(authTimer);
    if (connection) events.remove(connection);
  });
  socket.on("error", () => {
    clearTimeout(authTimer);
    if (connection) events.remove(connection);
  });
}

interface HttpContext {
  state: AppState;
  events: DaemonEvents;
  token: string;
  port: number;
  allowedOrigins: Set<string>;
  testApi: TestApi | null;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
  };
}

function sendJson(
  response: FastifyReply,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  response.code(status).headers({
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  }).send(payload);
}

function sendError(
  response: FastifyReply,
  status: number,
  message: string,
  origin: string | null,
): void {
  sendJson(
    response,
    status,
    { ok: false, error: message },
    origin ? corsHeaders(origin) : {},
  );
}

function authorizeHttp(
  request: FastifyRequest,
  response: FastifyReply,
  context: HttpContext,
): void {
  const origin = request.headers.origin ?? null;
  const originAllowed =
    origin === null || context.allowedOrigins.has(normalizeOrigin(origin));
  if (!validHost(request.headers.host, context.port)) {
    sendError(response, 403, "Host 不受信任", null);
    return;
  }
  if (!originAllowed) {
    sendError(response, 403, "Origin 不受信任", null);
    return;
  }
  let pathname: string;
  try {
    pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    sendError(response, 400, "请求地址无效", origin);
    return;
  }

  if (request.method === "OPTIONS") {
    response.code(204).headers({
      ...(origin ? corsHeaders(origin) : {}),
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "3600",
    });
    response.send();
    return;
  }

  if (pathname !== "/events") {
    const expected = `Bearer ${context.token}`;
    if (request.headers.authorization !== expected) {
      sendError(response, 401, "鉴权失败", origin);
      return;
    }
  }
}

function registerHttpRoutes(app: FastifyInstance, context: HttpContext): void {
  app.post("/rpc", async (request, response) => {
    const origin = request.headers.origin ?? null;
    const raw = typeof request.body === "string" ? request.body : "";
    const parsed = parseJson<{ cmd?: unknown; args?: unknown }>(raw);
    if (!parsed || typeof parsed.cmd !== "string") {
      sendError(
        response,
        400,
        "请求体无法解析: 请求体必须是包含 cmd 的 JSON 对象",
        origin,
      );
      return;
    }
    const args = parsed.args ?? {};
    context.testApi?.commands.push({ cmd: parsed.cmd, args });
    const result = await dispatch(context.state, parsed.cmd, args);
    const body = result ?? {
      ok: false,
      error: `未知命令: ${parsed.cmd}`,
    };
    sendJson(response, 200, body, origin ? corsHeaders(origin) : {});
  });

  const testApi = context.testApi;
  if (testApi) {
    app.post("/test/emit", async (request, response) => {
      const origin = request.headers.origin ?? null;
      const raw = typeof request.body === "string" ? request.body : "";
      const parsed = parseJson<{ event?: unknown; payload?: unknown }>(raw);
      if (!parsed || typeof parsed.event !== "string") {
        sendError(response, 400, "请求体无效", origin);
        return;
      }
      context.events.emit(parsed.event, parsed.payload);
      sendJson(response, 200, { ok: true }, origin ? corsHeaders(origin) : {});
    });
    app.get("/test/commands", async (request, response) => {
      const origin = request.headers.origin ?? null;
      sendJson(response, 200, testApi.commands, origin ? corsHeaders(origin) : {});
    });
    app.post("/test/seed-messages", async (request, response) => {
      const origin = request.headers.origin ?? null;
      const raw = typeof request.body === "string" ? request.body : "";
      const parsed = parseJson<{ sessionId?: unknown; count?: unknown; prefix?: unknown }>(raw);
      if (
        !parsed ||
        typeof parsed.sessionId !== "string" ||
        typeof parsed.count !== "number" ||
        typeof parsed.prefix !== "string"
      ) {
        sendError(response, 400, "请求体无效", origin);
        return;
      }
      for (let index = 1; index <= parsed.count; index += 1) {
        const role = index % 2 === 0 ? "assistant" : "user";
        try {
          context.state.db.appendMessage(
            parsed.sessionId,
            null,
            `seed-${index}`,
            role,
            "text",
            { text: `${parsed.prefix} #${index}` },
          );
        } catch (error) {
          sendError(response, 500, redactSecrets(String(error)), origin);
          return;
        }
      }
      sendJson(
        response,
        200,
        { ok: true, count: parsed.count },
        origin ? corsHeaders(origin) : {},
      );
    });
    app.post("/test/session-status", async (request, response) => {
      const origin = request.headers.origin ?? null;
      const raw = typeof request.body === "string" ? request.body : "";
      const parsed = parseJson<{ sessionId?: unknown; status?: unknown }>(raw);
      if (
        !parsed ||
        typeof parsed.sessionId !== "string" ||
        typeof parsed.status !== "string"
      ) {
        sendError(response, 400, "请求体无效", origin);
        return;
      }
      const status = parsed.status;
      if (!["idle", "running", "waiting_approval", "archived", "error"].includes(status)) {
        sendError(response, 400, "状态无效", origin);
        return;
      }
      try {
        context.state.db.updateSessionStatus(
          parsed.sessionId,
          status as SessionStatus,
        );
        sendJson(response, 200, { ok: true }, origin ? corsHeaders(origin) : {});
      } catch (error) {
        sendError(response, 500, redactSecrets(String(error)), origin);
      }
    });
  }

  app.setNotFoundHandler(async (request, response) => {
    sendError(response, 404, "Not Found", request.headers.origin ?? null);
  });
}
