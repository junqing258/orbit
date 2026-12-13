import { vi } from "vitest";

type CommandHandler = (args?: Record<string, unknown>) => unknown | Promise<unknown>;
type EventCallback = (event: { payload: unknown }) => void;

export const DEFAULT_DAEMON_CONNECTION = {
  url: "http://127.0.0.1:43917",
  token: "test-token",
};

/**
 * 后端测试替身：用内存实现 `/rpc` 和事件推送。
 * 组件和 store 测试可以把命令处理函数挂在这里。
 */
export class MockDaemonBridge {
  private handlers = new Map<string, CommandHandler>();
  private listeners = new Map<string, Set<EventCallback>>();
  private sequence = 0;
  public calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

  onCommand(cmd: string, handler: CommandHandler) {
    this.handlers.set(cmd, handler);
    return this;
  }

  async invoke(cmd: string, args?: Record<string, unknown>) {
    this.calls.push({ cmd, args });
    const handler = this.handlers.get(cmd);
    if (!handler) {
      throw new Error(`Unhandled mocked daemon command: ${cmd}`);
    }
    return handler(args);
  }

  listen(event: string, cb: EventCallback) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  emit(event: string, payload: unknown) {
    this.sequence += 1;
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      cb({ payload });
    }
  }

  reset() {
    this.handlers.clear();
    this.listeners.clear();
    this.sequence = 0;
    this.calls = [];
  }
}

/** 让前端认为存在可用的业务后端（不涉及 Electron 原生能力）。 */
export function installDaemonRuntime(
  connection = DEFAULT_DAEMON_CONNECTION,
) {
  Object.defineProperty(window, "__ORBIT_DAEMON__", {
    value: connection,
    configurable: true,
    writable: true,
  });
}

export function uninstallDaemonRuntime() {
  Reflect.deleteProperty(window, "__ORBIT_DAEMON__");
}

/** 安装 Electron preload 原生桥的测试替身。 */
export function installDesktopNative(
  overrides: Partial<import("@/lib/ipc/desktop-contract").NativeDesktop> = {},
) {
  const native: import("@/lib/ipc/desktop-contract").NativeDesktop = {
    pickDirectory: async () => null,
    pickFiles: async () => [],
    openExternal: vi.fn(async () => {}),
    fileAction: vi.fn(async () => null),
    getPathForFile: () => "",
    ...overrides,
  };
  Object.defineProperty(window, "orbitDesktopNative", {
    value: native,
    configurable: true,
    writable: true,
  });
  return native;
}

export function uninstallDesktopNative() {
  Reflect.deleteProperty(window, "orbitDesktopNative");
}

/** 把 `call()` 产生的 fetch 请求转到内存命令表。 */
export function createMockDaemonFetch(bridge: MockDaemonBridge) {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      cmd: string;
      args?: Record<string, unknown>;
    };
    try {
      const data = await bridge.invoke(body.cmd, body.args);
      return new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
  });
}
