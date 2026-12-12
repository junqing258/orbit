import type {
  BackendStatus,
  EventEnvelope,
} from "../src/lib/ipc/desktop-contract";
import { isAllowedRpcCommand } from "./rpc-allowlist";

export interface DaemonConnection {
  url: string;
  token: string;
  /** Increments whenever the supervisor replaces the backend connection. */
  generation: number;
}

/**
 * Supplies the current daemon connection and readiness. Task 4's supervisor
 * implements this; tests inject a controllable fake.
 */
export interface BackendRuntime {
  getStatus(): BackendStatus;
  getConnection(): DaemonConnection | null;
  /** Resolves after the current startup round is ready, or rejects with a readable error. */
  waitUntilReady(timeoutMs: number): Promise<DaemonConnection>;
  onStatus(listener: (status: BackendStatus) => void): () => void;
}

interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
}

type CreateSocket = (url: string) => SocketLike;
type FetchLike = typeof fetch;

const INITIAL_RECONNECT_DELAY_MS = 200;
const MAX_RECONNECT_DELAY_MS = 5000;
const READY_TIMEOUT_MS = 15_000;

export interface DaemonTransportDependencies {
  runtime: BackendRuntime;
  fetchImpl?: FetchLike;
  createSocket?: CreateSocket;
}

function websocketUrl(url: string): string {
  return url.replace(/^http/, "ws") + "/events";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns the single HTTP/WebSocket connection from Electron main to the daemon.
 * Renderer requests never carry their own URL or token: main fixes the
 * destination to the loopback connection supplied by the runtime.
 */
export class DaemonTransport {
  private readonly runtime: BackendRuntime;
  private readonly fetchImpl: FetchLike;
  private readonly createSocket: CreateSocket;
  private readonly unsubscribeRuntimeStatus: () => void;

  private socket: SocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
  private stopped = false;
  private status: BackendStatus;

  private readonly eventListeners = new Set<(event: EventEnvelope) => void>();
  private readonly statusListeners = new Set<(status: BackendStatus) => void>();

  constructor(dependencies: DaemonTransportDependencies) {
    this.runtime = dependencies.runtime;
    this.fetchImpl = dependencies.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.createSocket =
      dependencies.createSocket ??
      ((url) => new WebSocket(url) as unknown as SocketLike);
    this.status = this.runtime.getStatus();
    this.unsubscribeRuntimeStatus = this.runtime.onStatus((status) => {
      this.applyRuntimeStatus(status);
    });
  }

  start(): void {
    this.applyRuntimeStatus(this.runtime.getStatus());
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribeRuntimeStatus();
    this.clearReconnect();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  getStatus(): BackendStatus {
    return this.status;
  }

  onEvent(listener: (event: EventEnvelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStatus(listener: (status: BackendStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async rpc(
    cmd: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (typeof cmd !== "string" || !isAllowedRpcCommand(cmd)) {
      throw new Error(`未知业务命令: ${String(cmd)}`);
    }

    let connection = this.runtime.getConnection();
    if (!connection && this.runtime.getStatus() === "starting") {
      try {
        connection = await this.runtime.waitUntilReady(READY_TIMEOUT_MS);
      } catch (error) {
        throw new Error(`Orbit 后端尚未就绪：${errorMessage(error)}`);
      }
    }
    if (!connection) {
      throw new Error("Orbit 后端未连接，请稍后重试");
    }
    if (this.rpcConnectionChanged(connection.generation)) {
      throw new Error("Orbit 后端连接已更换，请重试");
    }

    let requestBody: string;
    try {
      requestBody = JSON.stringify({ cmd, args: args ?? {} });
    } catch {
      throw new Error("请求参数无法序列化");
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${connection.url}/rpc`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${connection.token}`,
          "Content-Type": "application/json",
        },
        body: requestBody,
      });
    } catch (error) {
      throw new Error(this.describeTransportError(error));
    }

    const body = (await response.json().catch(() => null)) as
      | { ok?: boolean; data?: unknown; error?: string }
      | null;
    if (!response.ok) {
      throw new Error(
        body?.error ?? `Orbit 后端请求失败（HTTP ${response.status}）`,
      );
    }
    if (body?.ok !== true) {
      throw new Error(body?.error ?? "Orbit 后端返回了无效响应");
    }
    return body.data;
  }

  /** After awaiting readiness the supervisor may have replaced the connection. */
  private rpcConnectionChanged(generation: number): boolean {
    const current = this.runtime.getConnection();
    if (!current) return true;
    return current.generation !== generation;
  }

  private describeTransportError(error: unknown): string {
    if (this.runtime.getStatus() !== "ready") {
      return "Orbit 后端连接已断开，请重试";
    }
    return `Orbit 后端请求失败：${errorMessage(error)}`;
  }

  private applyRuntimeStatus(status: BackendStatus): void {
    if (this.stopped) return;
    if (status === "ready") {
      this.setStatus("ready");
      this.ensureSocket();
    } else if (status === "disconnected") {
      this.setStatus("disconnected");
      this.closeSocket();
      this.scheduleReconnect();
    } else if (status === "starting") {
      this.setStatus("starting");
      this.closeSocket();
    } else {
      this.setStatus("failed");
      this.closeSocket();
      this.clearReconnect();
    }
  }

  private setStatus(status: BackendStatus): void {
    if (status === this.status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private ensureSocket(): void {
    if (this.stopped || this.socket) return;
    const connection = this.runtime.getConnection();
    if (!connection) return;

    let socket: SocketLike;
    try {
      socket = this.createSocket(websocketUrl(connection.url));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (socket !== this.socket) return;
      socket.send(JSON.stringify({ token: connection.token }));
    };
    socket.onmessage = (event) => {
      if (socket !== this.socket) return;
      this.handleSocketMessage(event.data);
    };
    socket.onerror = () => {
      if (socket !== this.socket) return;
      socket.close();
    };
    socket.onclose = () => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
      this.setStatus("disconnected");
      this.scheduleReconnect();
    };
  }

  private handleSocketMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let envelope: EventEnvelope;
    try {
      envelope = JSON.parse(data) as EventEnvelope;
    } catch {
      return;
    }
    if (envelope.event === "stream:ready") {
      this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
      this.setStatus("ready");
    }
    if (typeof envelope.event !== "string" || typeof envelope.seq !== "number") {
      return;
    }
    for (const listener of this.eventListeners) listener(envelope);
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    if (!this.runtime.getConnection()) return;
    const delay = this.reconnectDelay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureSocket();
      if (!this.socket) this.scheduleReconnect();
    }, delay);
    this.reconnectDelay = Math.min(
      this.reconnectDelay * 2,
      MAX_RECONNECT_DELAY_MS,
    );
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
  }
}
