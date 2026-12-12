import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BackendStatus,
  DesktopTransport,
  EventEnvelope,
} from "./desktop-contract";

const workspace = {
  id: "ws-bridge",
  name: "桥接项目",
  rootPath: "/tmp/ws-bridge",
  createdAt: 1,
  updatedAt: 1,
  lastOpenedAt: 1,
};

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.onclose?.();
  }
}

beforeEach(() => {
  vi.resetModules();
  delete window.orbitDesktopTransport;
  delete window.orbitDesktopNative;
  delete window.__ORBIT_DAEMON__;
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Electron transport bridge", () => {
  it("routes RPC through the bridge and loads the real workspace store", async () => {
    const rpc = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
      expect(cmd).toBe("workspace_list");
      expect(args).toEqual({});
      return [workspace];
    });
    const listeners: Array<(event: EventEnvelope) => void> = [];
    const statusListeners: Array<(status: BackendStatus) => void> = [];
    const transport: DesktopTransport = {
      rpc,
      onEvent: (listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
      getBackendStatus: async () => "ready",
      onBackendStatus: (listener) => {
        statusListeners.push(listener);
        return () => statusListeners.splice(statusListeners.indexOf(listener as (status: BackendStatus) => void), 1);
      },
    };
    window.orbitDesktopTransport = transport;

    const { ipc, hasDesktopBridge, hasDaemonRuntime } = await import("./client");
    expect(hasDesktopBridge()).toBe(true);
    expect(hasDaemonRuntime()).toBe(true);

    const { useWorkspaceStore } = await import("@/stores/workspaceStore");
    await useWorkspaceStore.getState().loadWorkspaces();

    const eventCallback = vi.fn();
    await ipc.onSessionTitleUpdated(eventCallback);

    expect(rpc).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().workspaces).toEqual([workspace]);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("ws-bridge");
    expect(useWorkspaceStore.getState().loading).toBe(false);
    expect(listeners.length).toBe(1);
  });

  it("subscribes events and recovery, handles ready/lagged/gaps, and unsubscribes", async () => {
    const listeners: Array<(event: EventEnvelope) => void> = [];
    const statusListeners: Array<(status: BackendStatus) => void> = [];
    const transport: DesktopTransport = {
      rpc: vi.fn(),
      onEvent: (listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
      getBackendStatus: async () => "ready",
      onBackendStatus: (listener) => {
        statusListeners.push(listener);
        return () => statusListeners.splice(statusListeners.indexOf(listener as (status: BackendStatus) => void), 1);
      },
    };
    window.orbitDesktopTransport = transport;

    const { ipc } = await import("./client");
    const recovered = vi.fn();
    const titleUpdates = vi.fn();
    const unlistenRecovered = await ipc.onBackendRecovered(recovered);
    const unlistenTitle = await ipc.onSessionTitleUpdated(titleUpdates);

    // A freshly loaded renderer gets one initial sync because the backend is ready.
    await Promise.resolve();
    expect(recovered).toHaveBeenCalled();

    const emit = (envelope: EventEnvelope) => listeners[0](envelope);

    emit({ event: "stream:ready", payload: null, seq: 10 });
    expect(recovered).toHaveBeenCalledTimes(2);

    emit({
      event: "session:title_updated",
      payload: { sessionId: "s1", title: "标题" },
      seq: 12,
    });
    // Sequence 11 is missing, so a refresh is triggered before the payload lands.
    expect(recovered).toHaveBeenCalledTimes(3);
    expect(titleUpdates).toHaveBeenCalledWith({ sessionId: "s1", title: "标题" });

    emit({
      event: "session:title_updated",
      payload: { sessionId: "s1", title: "标题 2" },
      seq: 13,
    });
    expect(recovered).toHaveBeenCalledTimes(3);
    expect(titleUpdates).toHaveBeenCalledTimes(2);

    emit({ event: "stream:lagged", payload: { missed: 3 }, seq: 13 });
    expect(recovered).toHaveBeenCalledTimes(4);

    // A reconnect resets the server sequence; the status listener clears ours.
    statusListeners[0]("disconnected");
    emit({
      event: "session:title_updated",
      payload: { sessionId: "s1", title: "重连后" },
      seq: 1,
    });
    expect(recovered).toHaveBeenCalledTimes(4);
    expect(titleUpdates).toHaveBeenCalledTimes(3);

    unlistenRecovered();
    unlistenTitle();
  });

  it("keeps duplicate subscriptions independent (StrictMode) and detaches when unused", async () => {
    let eventListener: ((event: EventEnvelope) => void) | null = null;
    let detachCount = 0;
    window.orbitDesktopTransport = {
      rpc: vi.fn(),
      onEvent: (listener) => {
        eventListener = listener;
        return () => {
          detachCount += 1;
          eventListener = null;
        };
      },
      getBackendStatus: async () => "ready",
      onBackendStatus: () => () => {},
    };

    const { ipc } = await import("./client");
    const callback = vi.fn();
    const first = await ipc.onSessionTitleUpdated(callback);
    const second = await ipc.onSessionTitleUpdated(callback);

    eventListener!({ event: "session:title_updated", payload: { n: 1 }, seq: 1 });
    expect(callback).toHaveBeenCalledTimes(2);

    first();
    // The remaining wrapper still listens.
    expect(detachCount).toBe(0);
    second();
    expect(detachCount).toBe(1);
    expect(eventListener).toBeNull();
  });
});

describe("Web transport fallback", () => {
  it("uses fetch and WebSocket when only the native mock is installed", async () => {
    window.orbitDesktopNative = {
      pickDirectory: async () => null,
      pickFiles: async () => [],
      openExternal: async () => {},
      fileAction: async () => null,
      getPathForFile: () => "",
    };
    window.__ORBIT_DAEMON__ = {
      url: "http://127.0.0.1:43917",
      token: "web-token",
    };
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, data: [workspace] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { ipc, hasDaemonRuntime } = await import("./client");
    expect(hasDaemonRuntime()).toBe(true);

    await ipc.workspaceList();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:43917/rpc",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer web-token",
        }),
        body: JSON.stringify({ cmd: "workspace_list", args: {} }),
      }),
    );

    const callback = vi.fn();
    await ipc.onSessionTitleUpdated(callback);
    const socket = FakeWebSocket.instances[0];
    expect(socket.url).toBe("ws://127.0.0.1:43917/events");
    socket.onopen?.();
    expect(socket.sent[0]).toBe(JSON.stringify({ token: "web-token" }));
    socket.onmessage?.({
      data: JSON.stringify({ event: "stream:ready", payload: null, seq: 1 }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        event: "session:title_updated",
        payload: { sessionId: "s1", title: "Web" },
        seq: 2,
      }),
    });
    expect(callback).toHaveBeenCalledWith({ sessionId: "s1", title: "Web" });
  });
});

describe("native bridge routing", () => {
  it("routes dialogs, external links and file actions through the native mock", async () => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    window.orbitDesktopNative = {
      pickDirectory: vi.fn(async () => "/tmp/中文 目录"),
      pickFiles: vi.fn(async () => ["/tmp/a.txt", "/tmp/中文 文件.txt"]),
      openExternal: vi.fn(async () => {}),
      fileAction: vi.fn(async () => "/tmp/copied.txt"),
      getPathForFile: vi.fn(() => "/tmp/-leading-dash.png"),
    };
    window.__ORBIT_DAEMON__ = {
      url: "http://127.0.0.1:43917",
      token: "web-token",
    };

    const { ipc } = await import("./client");
    await expect(ipc.pickDirectory()).resolves.toBe("/tmp/中文 目录");
    await expect(ipc.pickFiles()).resolves.toEqual([
      "/tmp/a.txt",
      "/tmp/中文 文件.txt",
    ]);
    await ipc.openExternal("https://example.com/report");
    expect(window.orbitDesktopNative.openExternal).toHaveBeenCalledWith(
      "https://example.com/report",
    );

    await ipc.fileOpen("报告 文件.pdf", "ws-1");
    expect(window.orbitDesktopNative.fileAction).toHaveBeenCalledWith({
      path: "报告 文件.pdf",
      workspaceId: "ws-1",
      action: "open",
    });

    await ipc.fileAction("报告 文件.pdf", "ws-1", "save_as");
    expect(window.orbitDesktopNative.fileAction).toHaveBeenCalledWith({
      path: "报告 文件.pdf",
      workspaceId: "ws-1",
      action: "save_as",
    });

    const file = new File(["content"], "photo.png");
    expect(ipc.getAttachmentPath(file)).toBe("/tmp/-leading-dash.png");

    window.orbitDesktopNative.getPathForFile = vi.fn(() => "");
    expect(ipc.getAttachmentPath(file)).toBe("");
  });
});
