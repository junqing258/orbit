import { afterEach, describe, expect, it, vi } from "vitest";

import type { BackendStatus, EventEnvelope } from "../src/lib/ipc/desktop-contract";
import {
  DaemonTransport,
  type BackendRuntime,
  type DaemonConnection,
} from "./daemon";

class FakeSocket {
  static created: FakeSocket[] = [];
  sent: string[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.created.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.onclose?.();
  }
}

const connection: DaemonConnection = {
  url: "http://127.0.0.1:4000",
  token: "transport-token",
  generation: 1,
};

function createRuntime(
  initialStatus: BackendStatus,
  initialConnection: DaemonConnection | null,
) {
  let status = initialStatus;
  let current = initialConnection;
  const listeners = new Set<(status: BackendStatus) => void>();
  const runtime: BackendRuntime = {
    getStatus: () => status,
    getConnection: () => current,
    waitUntilReady: vi.fn(async () => {
      if (!current) throw new Error("daemon start failed");
      return current;
    }),
    onStatus: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    runtime,
    setStatus(next: BackendStatus) {
      status = next;
      for (const listener of listeners) listener(next);
    },
    setConnection(next: DaemonConnection | null) {
      current = next;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  FakeSocket.created = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DaemonTransport rpc", () => {
  it("forwards the Bot workspace artifact command", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, data: { root: "/bot", entries: [] } }));
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({ runtime, fetchImpl });
    await expect(transport.rpc("bot_workspace_artifacts", {})).resolves.toEqual({ root: "/bot", entries: [] });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("posts the command to the runtime's fixed loopback connection", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, data: [{ id: "ws" }] }),
    );
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({
      runtime,
      fetchImpl,
      createSocket: (url) => new FakeSocket(url),
    });
    const data = await transport.rpc("workspace_list", {});

    expect(data).toEqual([{ id: "ws" }]);
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:4000/rpc",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer transport-token",
        }),
        body: JSON.stringify({ cmd: "workspace_list", args: {} }),
      }),
    );
  });

  it("rejects unknown and test-only commands before touching the network", async () => {
    const fetchImpl = vi.fn();
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({ runtime, fetchImpl });

    await expect(transport.rpc("test_emit", {})).rejects.toThrow("未知业务命令");
    await expect(transport.rpc("drop_tables", {})).rejects.toThrow("未知业务命令");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the daemon's readable business error", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: false, error: "未找到项目" }),
    );
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({ runtime, fetchImpl });

    await expect(transport.rpc("workspace_rename", {})).rejects.toThrow("未找到项目");
  });

  it("waits for the current readiness round while starting", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, data: [] }));
    const { runtime, setConnection } = createRuntime("starting", null);
    runtime.waitUntilReady = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      setConnection(connection);
      return connection;
    });
    const transport = new DaemonTransport({ runtime, fetchImpl });

    await transport.rpc("workspace_list", {});
    expect(runtime.waitUntilReady).toHaveBeenCalledWith(15_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a readable error when startup fails", async () => {
    const fetchImpl = vi.fn();
    const { runtime } = createRuntime("starting", null);
    runtime.waitUntilReady = vi.fn(async () => {
      throw new Error("锁冲突");
    });
    const transport = new DaemonTransport({ runtime, fetchImpl });

    await expect(transport.rpc("workspace_list", {})).rejects.toThrow(
      "Orbit 后端尚未就绪：锁冲突",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not send a request on a connection that changed while waiting", async () => {
    const fetchImpl = vi.fn();
    const { runtime, setConnection } = createRuntime("starting", null);
    runtime.waitUntilReady = vi.fn(async () => {
      setConnection({ ...connection, generation: 2 });
      return connection;
    });
    const transport = new DaemonTransport({ runtime, fetchImpl });

    await expect(transport.rpc("workspace_list", {})).rejects.toThrow(
      "Orbit 后端连接已更换，请重试",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ends an in-flight request with a disconnect error", async () => {
    const { runtime, setStatus } = createRuntime("ready", connection);
    let rejectFetch: (error: Error) => void = () => {};
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );
    const transport = new DaemonTransport({ runtime, fetchImpl });
    const pending = transport.rpc("workspace_list", {});
    setStatus("disconnected");
    rejectFetch(new Error("socket hang up"));

    await expect(pending).rejects.toThrow("Orbit 后端连接已断开，请重试");
  });
});

describe("DaemonTransport event socket", () => {
  it("authenticates, forwards events, and discards late events from an old socket", () => {
    const { runtime, setStatus } = createRuntime("ready", connection);
    const transport = new DaemonTransport({
      runtime,
      createSocket: (url) => new FakeSocket(url),
    });
    const events: EventEnvelope[] = [];
    const statuses: BackendStatus[] = [];
    transport.onEvent((event) => events.push(event));
    transport.onStatus((status) => statuses.push(status));
    transport.start();

    const first = FakeSocket.created[0];
    expect(first.url).toBe("ws://127.0.0.1:4000/events");
    first.onopen?.();
    expect(first.sent[0]).toBe(JSON.stringify({ token: "transport-token" }));

    first.onmessage?.({
      data: JSON.stringify({ event: "stream:ready", payload: null, seq: 1 }),
    });
    expect(transport.getStatus()).toBe("ready");

    first.onmessage?.({
      data: JSON.stringify({ event: "session:title_updated", payload: { n: 1 }, seq: 2 }),
    });
    expect(events.map((event) => event.event)).toEqual([
      "stream:ready",
      "session:title_updated",
    ]);

    // Simulate a reconnect: the old socket keeps delivering one late event.
    setStatus("disconnected");
    first.onclose?.();
    transport.start();
    setStatus("ready");
    const second = FakeSocket.created[1];
    expect(second).toBeDefined();

    first.onmessage?.({
      data: JSON.stringify({ event: "session:title_updated", payload: { n: 2 }, seq: 3 }),
    });
    expect(events).toHaveLength(2);

    second!.onmessage?.({
      data: JSON.stringify({ event: "stream:ready", payload: null, seq: 1 }),
    });
    second!.onmessage?.({
      data: JSON.stringify({ event: "session:title_updated", payload: { n: 3 }, seq: 2 }),
    });
    expect(events).toHaveLength(4);
    expect(events.at(-1)).toEqual({
      event: "session:title_updated",
      payload: { n: 3 },
      seq: 2,
    });

    transport.stop();
  });

  it("reconnects with backoff after the socket closes", () => {
    vi.useFakeTimers();
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({
      runtime,
      createSocket: (url) => new FakeSocket(url),
    });
    transport.start();
    expect(FakeSocket.created).toHaveLength(1);
    FakeSocket.created[0].onclose?.();
    expect(FakeSocket.created).toHaveLength(1);

    vi.advanceTimersByTime(200);
    expect(FakeSocket.created).toHaveLength(2);
    transport.stop();
  });

  it("detaches listeners", () => {
    const { runtime } = createRuntime("ready", connection);
    const transport = new DaemonTransport({
      runtime,
      createSocket: (url) => new FakeSocket(url),
    });
    const listener = vi.fn();
    const unsubscribe = transport.onEvent(listener);
    transport.start();
    const socket = FakeSocket.created[0];
    socket.onmessage?.({
      data: JSON.stringify({ event: "stream:ready", payload: null, seq: 1 }),
    });
    unsubscribe();
    socket.onmessage?.({
      data: JSON.stringify({ event: "session:title_updated", payload: {}, seq: 2 }),
    });
    expect(listener).toHaveBeenCalledTimes(1);
    transport.stop();
  });
});
