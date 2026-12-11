import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = process.cwd();

export interface DaemonWorkspace {
  id: string;
  name: string;
  rootPath: string;
}

export interface DaemonSession {
  id: string;
  workspaceId: string;
  title: string;
}

export interface DaemonConnection {
  url: string;
  token: string;
}

export interface E2EDaemon extends DaemonConnection {
  dataDir: string;
  homeDir: string;
  rootDir: string;
  mockCodexPath: string;
  rpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  seedWorkspace(name?: string): Promise<DaemonWorkspace>;
  seedSession(workspaceId: string, title: string): Promise<DaemonSession>;
  seedMessages(sessionId: string, count: number, prefix: string): Promise<void>;
  setSessionStatus(sessionId: string, status: string): Promise<void>;
  emit(event: string, payload: unknown): Promise<void>;
  commands(): Promise<Array<{ cmd: string; args?: Record<string, unknown> }>>;
  makeDirectory(name: string): string;
  /** 用相同的端口、令牌和数据目录重启后端，模拟“只重启 orbit-daemon”。 */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

function targetDir(): string {
  const configured = process.env.CARGO_TARGET_DIR;
  return configured ? path.resolve(REPO_ROOT, configured) : path.join(REPO_ROOT, "target");
}

let buildPromise: Promise<void> | null = null;

/** 构建 E2E 需要的两个二进制；cargo 已是最新时几乎立即返回。 */
export function ensureDaemonBinaries(): Promise<void> {
  buildPromise ??= Promise.resolve().then(() => {
    execFileSync(
      "cargo",
      ["build", "-p", "orbit-daemon", "-p", "orbit-testkit", "--bins"],
      { cwd: REPO_ROOT, stdio: "inherit", timeout: 15 * 60 * 1000 },
    );
  });
  return buildPromise;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForReady(child: ChildProcess, url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`orbit-daemon 启动超时：${url}`));
    }, 30_000);
    const onData = (chunk: Buffer) => {
      if (chunk.toString().includes("orbit-daemon listening on")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`orbit-daemon 在就绪前退出（code=${code}）`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

export async function startDaemon(): Promise<E2EDaemon> {
  await ensureDaemonBinaries();
  const target = targetDir();
  const daemonBin = path.join(target, "debug", "orbit-daemon");
  const mockCodexPath = path.join(target, "debug", "mock-codex");
  for (const binary of [daemonBin, mockCodexPath]) {
    if (!fs.existsSync(binary)) {
      throw new Error(`缺少 E2E 二进制：${binary}，请先运行 cargo build`);
    }
  }

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-"));
  const homeDir = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  const token = crypto.randomUUID();
  const url = `http://127.0.0.1:${port}`;

  let stderr = "";
  const spawnDaemon = () => {
    const proc = spawn(
      daemonBin,
      [
        "--port",
        String(port),
        "--token",
        token,
        "--data-dir",
        dataDir,
        "--allow-origin",
        "http://127.0.0.1:1420",
        "--allow-origin",
        "http://localhost:1420",
        "--test-api",
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: homeDir,
          CODEX_HOME: path.join(homeDir, ".codex"),
          RUST_LOG: "warn",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    return proc;
  };

  let child = spawnDaemon();

  try {
    await waitForReady(child, url);
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${String(error)}\n${stderr}`);
  }

  const stopChild = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  };

  const httpJson = async <T>(route: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(`${url}${route}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      throw new Error(`orbit-daemon ${route} 返回 HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  };

  const rpc = async <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> => {
    const body = await httpJson<{ ok: boolean; data?: T; error?: string }>("/rpc", {
      method: "POST",
      body: JSON.stringify({ cmd, args }),
    });
    if (!body.ok) throw new Error(body.error ?? `RPC ${cmd} 失败`);
    return body.data as T;
  };

  const settings = await rpc<Record<string, unknown>>("settings_get");
  const staticServer = (settings.staticServer ?? {}) as Record<string, unknown>;
  await rpc("settings_update", {
    settings: {
      ...settings,
      codexPath: mockCodexPath,
      defaultProviderId: null,
      defaultModel: "gpt-5.3-codex",
      staticServer: { ...staticServer, enabled: false },
    },
  });

  const daemon: E2EDaemon = {
    url,
    token,
    dataDir,
    homeDir,
    rootDir,
    mockCodexPath,
    rpc,
    seedWorkspace: async (name) => {
      const rootPath = daemon.makeDirectory(name ?? "workspace");
      return rpc<DaemonWorkspace>("workspace_add", {
        rootPath,
        name: name ?? path.basename(rootPath),
      });
    },
    seedSession: async (workspaceId, title) =>
      rpc<DaemonSession>("session_create", {
        workspaceId,
        title,
        providerId: null,
        model: "gpt-5.3-codex",
      }),
    seedMessages: async (sessionId, count, prefix) => {
      await httpJson("/test/seed-messages", {
        method: "POST",
        body: JSON.stringify({ sessionId, count, prefix }),
      });
    },
    setSessionStatus: async (sessionId, status) => {
      await httpJson("/test/session-status", {
        method: "POST",
        body: JSON.stringify({ sessionId, status }),
      });
    },
    emit: async (event, payload) => {
      await httpJson("/test/emit", {
        method: "POST",
        body: JSON.stringify({ event, payload }),
      });
    },
    commands: () => httpJson("/test/commands"),
    makeDirectory: (name) => {
      const directory = path.join(rootDir, name);
      fs.mkdirSync(directory, { recursive: true });
      return directory;
    },
    restart: async () => {
      await stopChild();
      stderr = "";
      child = spawnDaemon();
      await waitForReady(child, url);
    },
    stop: async () => {
      await stopChild();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };

  return daemon;
}
