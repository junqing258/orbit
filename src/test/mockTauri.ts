import { vi } from "vitest";

type CommandHandler = (args?: Record<string, unknown>) => unknown | Promise<unknown>;
type EventCallback = (event: { payload: unknown }) => void;

/**
 * In-memory Tauri v2 IPC mock harness for frontend unit & component integration tests.
 * Lets tests register command handlers and emit synthetic backend events (`agent:stream_batch`, etc.).
 */
export class MockTauriBridge {
  private handlers = new Map<string, CommandHandler>();
  private listeners = new Map<string, Set<EventCallback>>();
  public calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

  onCommand(cmd: string, handler: CommandHandler) {
    this.handlers.set(cmd, handler);
    return this;
  }

  async invoke(cmd: string, args?: Record<string, unknown>) {
    this.calls.push({ cmd, args });
    const handler = this.handlers.get(cmd);
    if (!handler) {
      throw new Error(`Unhandled mocked Tauri command: ${cmd}`);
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
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      cb({ payload });
    }
  }

  reset() {
    this.handlers.clear();
    this.listeners.clear();
    this.calls = [];
  }
}

export function installTauriRuntimeFlag() {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    value: { mock: true },
    configurable: true,
    writable: true,
  });
}

export function createMockIpcModule(bridge: MockTauriBridge) {
  return {
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      bridge.invoke(cmd, args),
    ),
    listen: vi.fn((event: string, cb: EventCallback) =>
      Promise.resolve(bridge.listen(event, cb)),
    ),
  };
}
