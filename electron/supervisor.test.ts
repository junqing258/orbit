import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DaemonSupervisor, type DaemonSupervisorOptions } from "./supervisor";

let pidCounter = 900_000;

class FakeChild extends EventEmitter {
  readonly pid = (pidCounter += 1);
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly written: string[] = [];
  readonly stdin = {
    write: (data: string) => {
      this.written.push(data);
      return true;
    },
    end: () => {
      this.written.push("<end>");
      queueMicrotask(() => this.exit(0));
    },
  };

  constructor(
    readonly command: string,
    readonly args: string[],
  ) {
    super();
  }

  kill = vi.fn((_signal?: NodeJS.Signals) => {
    this.exit(0, "SIGTERM");
    return true;
  });

  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  sendStdout(line: string) {
    this.stdout.emit("data", Buffer.from(line));
  }

  sendStderr(line: string) {
    this.stderr.emit("data", Buffer.from(line));
  }
}

const workspaces: TempDir[] = [];

class TempDir {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-supervisor-test-"));
  readonly data = path.join(this.root, "data");
  constructor() {
    fs.mkdirSync(this.data, { recursive: true });
    workspaces.push(this);
  }
}

afterEach(() => {
  while (workspaces.length) {
    fs.rmSync(workspaces.pop()!.root, { recursive: true, force: true });
  }
});

function waitTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await waitTick();
  }
}

function createSupervisor(
  overrides: Partial<DaemonSupervisorOptions> = {},
): { supervisor: DaemonSupervisor; children: FakeChild[] } {
  const temp = new TempDir();
  const children: FakeChild[] = [];
  let tokenIndex = 0;
  const spawnImpl = ((command: string, args: string[]) => {
    const child = new FakeChild(command, args);
    children.push(child);
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  const supervisor = new DaemonSupervisor({
    isPackaged: false,
    resourcesPath: "",
    appPath: path.resolve(__dirname, ".."),
    env: {},
    dataDir: temp.data,
    randomToken: () => `token-${(tokenIndex += 1)}`,
    spawnImpl,
    startupTimeoutMs: 1000,
    stopTimeoutMs: 50,
    ...overrides,
  });
  return { supervisor, children };
}

function readyChild(child: FakeChild, port: number): void {
  child.sendStdout(
    `${JSON.stringify({
      type: "ready",
      version: 1,
      url: `http://127.0.0.1:${port}`,
    })}\n`,
  );
}

describe("DaemonSupervisor launch", () => {
  it("uses the persistent default data and credentials in normal development mode", async () => {
    const { supervisor, children } = createSupervisor({ dataDir: undefined });
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    expect(children[0].args).toContain("--desktop-sidecar");
    expect(children[0].args).not.toContain("--data-dir");
    expect(children[0].args).not.toContain("--fallback-credentials");
    readyChild(children[0], 4099);
    await starting;
    await supervisor.stop();
  });
  it("spawns the desktop sidecar, validates the handshake, and stops cleanly", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    const child = children[0];
    expect(child.args).toEqual(
      expect.arrayContaining(["--desktop-sidecar", "--fallback-credentials"]),
    );
    expect(child.written[0]).toBe(
      `${JSON.stringify({ version: 1, token: "token-1" })}\n`,
    );
    expect(supervisor.getStatus()).toBe("starting");

    readyChild(child, 4100);
    await starting;
    expect(supervisor.getStatus()).toBe("ready");
    expect(supervisor.getConnection()).toMatchObject({
      url: "http://127.0.0.1:4100",
      token: "token-1",
      generation: 1,
    });

    await supervisor.stop();
    await expect(supervisor.stop()).resolves.toBeUndefined();
    expect(child.written.at(-1)).toBe("<end>");
  });

  it("coalesces concurrent starts into one child", async () => {
    const { supervisor, children } = createSupervisor();
    const first = supervisor.start();
    const second = supervisor.start();
    await waitFor(() => children.length === 1);
    readyChild(children[0], 4101);
    await Promise.all([first, second]);
    expect(children).toHaveLength(1);
    expect(supervisor.getStatus()).toBe("ready");
    await supervisor.stop();
  });

  it("rejects a child that exits before ready with its stderr reason", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    children[0].sendStderr("数据目录已被另一个 Orbit 后端使用\n");
    children[0].exit(1);
    await expect(starting).rejects.toThrow("就绪前退出");
    expect(supervisor.getStatus()).toBe("failed");
    expect(supervisor.getFailureReason()).toContain("另一个 Orbit 后端");
  });

  it("rejects an invalid handshake version and address", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    children[0].sendStdout(
      `${JSON.stringify({ type: "ready", version: 2, url: "http://127.0.0.1:1" })}\n`,
    );
    await expect(starting).rejects.toThrow("协议版本");
    expect(supervisor.getStatus()).toBe("failed");

    const second = createSupervisor();
    const startingSecond = second.supervisor.start();
    await waitFor(() => second.children.length === 1);
    second.children[0].sendStdout(
      `${JSON.stringify({ type: "ready", version: 1, url: "http://10.0.0.1:1" })}\n`,
    );
    await expect(startingSecond).rejects.toThrow("loopback");
  });

  it("times out a silent child", async () => {
    const { supervisor, children } = createSupervisor({ startupTimeoutMs: 30 });
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    await expect(starting).rejects.toThrow("启动超时");
    expect(supervisor.getStatus()).toBe("failed");
    expect(children[0].kill).toHaveBeenCalled();
  });

  it("rejects external URLs that are not loopback", async () => {
    const { supervisor } = createSupervisor({
      env: {
        ORBIT_DAEMON_URL: "https://remote.example.com",
        ORBIT_DAEMON_TOKEN: "external",
      },
    });
    await expect(supervisor.start()).rejects.toThrow("loopback");
    expect(supervisor.getStatus()).toBe("failed");
  });

  it("connects to a configured external daemon without spawning", async () => {
    const { supervisor, children } = createSupervisor({
      env: {
        ORBIT_DAEMON_URL: "http://127.0.0.1:43917",
        ORBIT_DAEMON_TOKEN: "external-token",
      },
    });
    await supervisor.start();
    expect(children).toHaveLength(0);
    expect(supervisor.getStatus()).toBe("ready");
    expect(supervisor.getConnection()).toMatchObject({
      url: "http://127.0.0.1:43917",
      token: "external-token",
    });
  });
});

describe("DaemonSupervisor recovery", () => {
  it("restarts once with a new port and token after an unexpected exit", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    readyChild(children[0], 4200);
    await starting;
    await waitFor(() => supervisor.getStatus() === "ready");
    const statuses: string[] = [];
    supervisor.onStatus((status) => statuses.push(status));

    children[0].exit(1);
    await waitFor(() => supervisor.getStatus() === "disconnected");
    await waitFor(() => children.length === 2);
    readyChild(children[1], 4201);
    await waitFor(() => supervisor.getStatus() === "ready");
    expect(statuses).toContain("disconnected");
    expect(supervisor.getConnection()).toMatchObject({
      url: "http://127.0.0.1:4201",
      token: "token-2",
      generation: 2,
    });

    // A second unexpected exit waits for explicit user retry.
    children[1].exit(1);
    await waitFor(() => supervisor.getStatus() === "failed");
    expect(children).toHaveLength(2);
    expect(supervisor.getFailureReason()).toContain("请重试");
    await supervisor.stop();
  });

  it("explicit retry relaunches after a failed start", async () => {
    const { supervisor, children } = createSupervisor();
    await expect(
      (async () => {
        const starting = supervisor.start();
        await waitFor(() => children.length === 1);
        children[0].sendStdout("not json\n");
        return starting;
      })(),
    ).rejects.toThrow();
    expect(supervisor.getStatus()).toBe("failed");

    void supervisor.retry();
    await waitFor(() => children.length === 2);
    readyChild(children[1], 4300);
    await waitFor(() => supervisor.getStatus() === "ready");
    expect(supervisor.getConnection()?.url).toBe("http://127.0.0.1:4300");
    await supervisor.stop();
  });

  it("resolves waitUntilReady with the current startup round and times out", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    const waiting = supervisor.waitUntilReady(500);
    readyChild(children[0], 4400);
    await starting;
    expect((await waiting).url).toBe("http://127.0.0.1:4400");

    const second = createSupervisor();
    const ignoredStart = second.supervisor.start().catch(() => {});
    await waitFor(() => second.children.length === 1);
    await expect(second.supervisor.waitUntilReady(20)).rejects.toThrow(
      "启动超时",
    );
    await second.supervisor.stop();
    await ignoredStart;
  });

  it("kills the owned child from the test control", async () => {
    const { supervisor, children } = createSupervisor();
    const starting = supervisor.start();
    await waitFor(() => children.length === 1);
    readyChild(children[0], 4500);
    await starting;
    await waitFor(() => supervisor.getStatus() === "ready");
    supervisor.killForTest();
    await waitFor(() => children.length === 2);
    readyChild(children[1], 4501);
    await waitFor(() => supervisor.getStatus() === "ready");
    expect(supervisor.getConnection()?.url).toBe("http://127.0.0.1:4501");
    await supervisor.stop();
  });
});
