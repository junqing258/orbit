import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { startMockLlm } from "../../testkit/mock-llm-server";

const REPO_ROOT = process.cwd();
const BACKEND_ENTRY = path.join(REPO_ROOT, "dist-electron", "backend.cjs");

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
  mockBaseUrl: string;
  rpc<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  seedWorkspace(name?: string): Promise<DaemonWorkspace>;
  seedSession(workspaceId: string, title: string): Promise<DaemonSession>;
  seedMessages(sessionId: string, count: number, prefix: string): Promise<void>;
  setSessionStatus(sessionId: string, status: string): Promise<void>;
  emit(event: string, payload: unknown): Promise<void>;
  commands(): Promise<Array<{ cmd: string; args?: Record<string, unknown> }>>;
  makeDirectory(name: string): string;
  /** Restart the backend with the same port, token and data directory. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

let buildPromise: Promise<void> | null = null;

/** Builds the TypeScript backend bundle and helper binaries once per run. */
export function ensureDaemonBinaries(): Promise<void> {
  buildPromise ??= Promise.resolve().then(() => {
    execFileSync(process.execPath, ["scripts/build-electron.mjs"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      timeout: 5 * 60 * 1000,
    });
    execFileSync("sh", ["scripts/build-native-helpers.sh"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
      timeout: 5 * 60 * 1000,
    });
    for (const required of [BACKEND_ENTRY]) {
      if (!fs.existsSync(required)) {
        throw new Error(`缺少 E2E 构建产物：${required}`);
      }
    }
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
      reject(new Error(`Orbit 后端启动超时：${url}`));
    }, 30_000);
    const onData = (chunk: Buffer) => {
      if (chunk.toString().includes("orbit-backend listening on")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`Orbit 后端在就绪前退出（code=${code}）`));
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

interface TestProvider {
  id: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

export async function startDaemon(provider?: TestProvider): Promise<E2EDaemon> {
  await ensureDaemonBinaries();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-"));
  const homeDir = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "data");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const mock = provider ? null : await startMockLlm();
  const providerId = provider?.id ?? "mock";
  const model = provider?.model ?? "mock-model";
  const baseUrl = provider?.baseUrl ?? mock!.baseUrl;
  const credentialRef = provider ? `orbit:provider:${provider.id}` : null;
  const localDataDir = process.platform === "darwin"
    ? path.join(homeDir, "Library", "Application Support")
    : path.join(homeDir, "xdg-data");
  if (provider && credentialRef) {
    const credentialsDir = path.join(localDataDir, "Orbit");
    fs.mkdirSync(credentialsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(credentialsDir, ".credentials.json"),
      JSON.stringify({ [credentialRef]: provider.apiKey }),
      { mode: 0o600 },
    );
  }
  // Tool subprocesses must not inherit the live provider credential.
  const childEnv = { ...process.env };
  delete childEnv.DEEPSEEK_API_KEY;

  const port = await freePort();
  const token = crypto.randomUUID();
  const url = `http://127.0.0.1:${port}`;

  let stderr = "";
  const spawnDaemon = () => {
    const proc = spawn(
      process.execPath,
      [
        BACKEND_ENTRY,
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
          ...childEnv,
          HOME: homeDir,
          ...(provider ? { XDG_DATA_HOME: localDataDir, LOCALAPPDATA: localDataDir } : {}),
          CODEX_HOME: path.join(homeDir, ".codex"),
          ORBIT_NATIVE_HELPER_DIR: path.join(REPO_ROOT, "native", "macos", "bin"),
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
    await mock?.close().catch(() => undefined);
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
      throw new Error(`Orbit 后端 ${route} 返回 HTTP ${response.status}`);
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

  {
    const db = new DatabaseSync(path.join(dataDir, "orbit.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare(
        `INSERT OR REPLACE INTO providers (
           id, name, source, agent_type, base_url, credential_ref,
           default_model, config_version, enabled, extra_json, updated_at
         ) VALUES (?, ?, 'custom', 'codex', ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        providerId,
        provider ? providerId : "Mock Provider",
        baseUrl,
        credentialRef,
        model,
        provider ? "live-v1" : "mock-v1",
        JSON.stringify({
          apiFormat: provider ? "openai-chat" : "openai-responses",
          authMode: "bearer",
          models: [
            {
              id: model,
              displayName: provider ? model : "Mock Model",
              reasoningLevels: provider ? ["none", "high"] : ["low", "medium", "high"],
              contextWindow: provider ? 1_048_576 : 128000,
              autoCompactTokenLimit: null,
            },
            ...(provider ? [] : [{
              id: "mock-model-2",
              displayName: "Mock Model 2",
              reasoningLevels: ["low", "medium", "high"],
              contextWindow: 128000,
              autoCompactTokenLimit: null,
            }]),
          ],
        }),
        Date.now(),
      );
    } finally {
      db.close();
    }
  }
  const settings = await rpc<Record<string, unknown>>("settings_get");
  const staticServer = (settings.staticServer ?? {}) as Record<string, unknown>;
  const kernel = (settings.kernel ?? {}) as Record<string, unknown>;
  await rpc("settings_update", {
    settings: {
      ...settings,
      defaultProviderId: providerId,
      defaultModel: model,
      staticServer: { ...staticServer, enabled: false },
      kernel: { ...kernel, progressUpdates: false },
    },
  });

  const daemon: E2EDaemon = {
    url,
    token,
    dataDir,
    homeDir,
    rootDir,
    mockBaseUrl: mock?.baseUrl ?? "",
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
        providerId,
        model,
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
      await mock?.close().catch(() => undefined);
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };

  return daemon;
}
