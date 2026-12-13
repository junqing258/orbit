import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BackendStatus } from "../src/lib/ipc/desktop-contract";
import type { BackendRuntime, DaemonConnection } from "./daemon";

const STARTUP_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;

export interface DaemonSupervisorOptions {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
  randomToken?: () => string;
  startupTimeoutMs?: number;
  stopTimeoutMs?: number;
  log?: (message: string) => void;
  /** Test-only override of the owned daemon's data directory. */
  dataDir?: string;
}

interface ReadyWaiter {
  resolve: (connection: DaemonConnection) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReadyFrame {
  type?: string;
  version?: number;
  url?: string;
}

function isLoopbackDaemonUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      url.port !== ""
    );
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns the packaged/development daemon child or the explicit external
 * connection. Implements `BackendRuntime` for the renderer transport.
 */
export class DaemonSupervisor implements BackendRuntime {
  private readonly options: Required<
    Pick<
      DaemonSupervisorOptions,
      | "isPackaged"
      | "resourcesPath"
      | "appPath"
      | "spawnImpl"
      | "randomToken"
      | "startupTimeoutMs"
      | "stopTimeoutMs"
    >
  > &
    Pick<DaemonSupervisorOptions, "env" | "log" | "dataDir">;

  private status: BackendStatus = "starting";
  private connection: DaemonConnection | null = null;
  private generation = 0;
  private child: ChildProcess | null = null;
  private stderrBuffer = "";
  private startPromise: Promise<DaemonConnection | null> | null = null;
  private stopPromise: Promise<void> | null = null;
  private stopping = false;
  private autoRestarted = false;
  private readyOnce = false;
  private failureReason: string | null = null;
  private readonly cleanupPaths: string[] = [];
  private readonly statusListeners = new Set<(status: BackendStatus) => void>();
  private readonly readyWaiters = new Set<ReadyWaiter>();

  constructor(options: DaemonSupervisorOptions) {
    this.options = {
      isPackaged: options.isPackaged,
      resourcesPath: options.resourcesPath,
      appPath: options.appPath,
      spawnImpl: options.spawnImpl ?? spawn,
      randomToken: options.randomToken ?? (() => crypto.randomUUID()),
      startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
      stopTimeoutMs: options.stopTimeoutMs ?? STOP_TIMEOUT_MS,
      env: options.env,
      log: options.log,
      dataDir: options.dataDir,
    };
  }

  getStatus(): BackendStatus {
    return this.status;
  }

  getConnection(): DaemonConnection | null {
    return this.connection;
  }

  getFailureReason(): string | null {
    return this.failureReason;
  }

  getDaemonPid(): number | null {
    return this.child?.pid ?? null;
  }

  onStatus(listener: (status: BackendStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.stopping) throw new Error("Orbit 正在退出");
    if (this.status === "ready" && this.connection) return;
    let external: { url: string; token: string } | null;
    try {
      external = this.externalConnection();
    } catch (error) {
      this.failLaunch(errorMessage(error));
      throw error;
    }
    if (external) {
      this.generation += 1;
      this.connection = { ...external, generation: this.generation };
      this.failureReason = null;
      this.setStatus("ready");
      this.resolveReadyWaiters(this.connection);
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    const promise = this.launch();
    this.startPromise = promise;
    try {
      const connection = await promise;
      if (!connection) throw new Error(this.failureReason ?? "Orbit 后端启动失败");
    } finally {
      if (this.startPromise === promise) this.startPromise = null;
    }
  }

  /** Explicit user retry: reset the one automatic restart and relaunch. */
  async retry(): Promise<void> {
    if (this.stopping) return;
    this.autoRestarted = false;
    this.failureReason = null;
    this.startPromise = null;
    this.connection = null;
    this.setStatus("starting");
    if (this.child) await this.stopChild();
    try {
      await this.start();
    } catch {
      // launch() already records the readable failure reason.
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.shutdown();
    return this.stopPromise;
  }

  async waitUntilReady(timeoutMs: number): Promise<DaemonConnection> {
    if (this.status === "ready" && this.connection) return this.connection;
    if (this.status === "failed") {
      throw new Error(this.failureReason ?? "Orbit 后端启动失败");
    }
    return new Promise<DaemonConnection>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          if (!this.readyWaiters.delete(waiter)) return;
          reject(new Error("Orbit 后端启动超时"));
        }, timeoutMs),
      };
      this.readyWaiters.add(waiter);
    });
  }

  private resolveReadyWaiters(connection: DaemonConnection): void {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(connection);
    }
    this.readyWaiters.clear();
  }

  private rejectReadyWaiters(error: Error): void {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.readyWaiters.clear();
  }

  /** Test control: crash the owned child so the automatic restart path runs. */
  killForTest(): void {
    const child = this.child;
    if (!child) throw new Error("没有正在运行的 Orbit 后端");
    this.signalChild(child, "SIGKILL");
  }

  private externalConnection(): { url: string; token: string } | null {
    if (this.options.isPackaged) return null;
    const env = this.options.env ?? process.env;
    const url = env.ORBIT_DAEMON_URL?.trim().replace(/\/+$/, "") ?? "";
    const token = env.ORBIT_DAEMON_TOKEN?.trim() ?? "";
    if (!url || !token) return null;
    if (!isLoopbackDaemonUrl(url)) {
      throw new Error("ORBIT_DAEMON_URL 必须是本机 loopback 地址");
    }
    return { url, token };
  }

  private setStatus(status: BackendStatus): void {
    if (status === this.status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  private sanitizedEnv(): NodeJS.ProcessEnv {
    const env = { ...(this.options.env ?? process.env) };
    for (const key of [
      "ORBIT_DAEMON_URL",
      "ORBIT_DAEMON_TOKEN",
      "ORBIT_DAEMON_PORT",
      "ORBIT_DAEMON_ORIGINS",
      "ORBIT_DAEMON_DATA_DIR",
      "ORBIT_DAEMON_TEST_API",
      "ORBIT_DAEMON_FALLBACK_CREDENTIALS",
    ]) {
      delete env[key];
    }
    return env;
  }

  private backendEntry(): string {
    if (this.options.isPackaged) {
      return path.join(this.options.resourcesPath, "backend.cjs");
    }
    return path.join(this.options.appPath, "dist-electron", "backend.cjs");
  }

  private nativeHelperDir(): string {
    if (this.options.isPackaged) {
      return this.options.resourcesPath;
    }
    return path.join(this.options.appPath, "native", "macos", "bin");
  }

  private prepareDataDir(): string {
    if (this.options.isPackaged) {
      // Release keeps the shared macOS data directory.
      return "";
    }
    if (this.options.dataDir) {
      fs.mkdirSync(this.options.dataDir, { recursive: true });
      return this.options.dataDir;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-electron-dev-"));
    this.cleanupPaths.push(root);
    const dataDir = path.join(root, "data");
    const credentialsDir = path.join(root, "credentials");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(credentialsDir, { recursive: true });
    return dataDir;
  }

  private async launch(): Promise<DaemonConnection | null> {
    if (this.stopping) throw new Error("Orbit 正在退出");
    this.failureReason = null;
    const token = this.options.randomToken();
    const dataDir = this.prepareDataDir();
    const args = [this.backendEntry(), "--desktop-sidecar"];
    if (dataDir) args.push("--data-dir", dataDir);
    if (!this.options.isPackaged) args.push("--fallback-credentials");

    const child = this.options.spawnImpl(process.execPath, args, {
      // In a packaged app `appPath` points at app.asar (a file), which cannot
      // be used as a working directory. Run beside the packaged resources.
      cwd: this.options.isPackaged
        ? this.options.resourcesPath
        : this.options.appPath,
      env: {
        ...this.sanitizedEnv(),
        // Electron's binary doubles as Node for the owned TypeScript backend.
        ELECTRON_RUN_AS_NODE: "1",
        ORBIT_NATIVE_HELPER_DIR: this.nativeHelperDir(),
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.stderrBuffer = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.stderrBuffer = (this.stderrBuffer + text).slice(-8192);
      for (const line of text.split("\n")) {
        if (line.trim()) this.log(line);
      }
    });
    child.on("error", (error) => {
      if (child !== this.child) return;
      this.failLaunch(`无法启动 Orbit 后端：${errorMessage(error)}`);
    });
    child.on("exit", (code, signal) => {
      this.handleChildExit(child, code, signal);
    });
    child.stdin?.write(
      `${JSON.stringify({ version: 1, token })}\n`,
    );

    try {
      const frame = await this.readReadyFrame(child);
      const ready = this.parseReadyFrame(frame);
      this.generation += 1;
      this.connection = { url: ready.url, token, generation: this.generation };
      this.readyOnce = true;
      this.failureReason = null;
      this.setStatus("ready");
      this.log(`orbit-backend ready at ${ready.url}`);
      this.resolveReadyWaiters(this.connection);
      return this.connection;
    } catch (error) {
      this.failureReason =
        errorMessage(error) ||
        (this.stderrBuffer.trim()
          ? `Orbit 后端启动失败：${this.stderrBuffer.trim().split("\n").at(-1)}`
          : "Orbit 后端启动失败");
      this.signalChild(child, "SIGKILL");
      this.child = null;
      this.setStatus("failed");
      this.rejectReadyWaiters(new Error(this.failureReason));
      return null;
    }
  }

  private readReadyFrame(child: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error(`Orbit 后端启动超时（${this.options.startupTimeoutMs} ms）`));
      }, this.options.startupTimeoutMs);
      const onData = (chunk: Buffer | string) => {
        buffer += chunk.toString();
        const newline = buffer.indexOf("\n");
        if (newline >= 0) finish(null, buffer.slice(0, newline));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const details = this.stderrBuffer.trim().split("\n").at(-1);
        finish(
          new Error(
            `Orbit 后端在就绪前退出（${signal ?? `code=${code}`}）${details ? `：${details}` : ""}`,
          ),
        );
      };
      const finish = (error: Error | null, line?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
        if (error) reject(error);
        else resolve(line ?? "");
      };
      const onError = (error: Error) => finish(error);
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  private parseReadyFrame(line: string): { url: string } {
    let frame: ReadyFrame;
    try {
      frame = JSON.parse(line) as ReadyFrame;
    } catch {
      throw new Error("Orbit 后端握手不是有效 JSON");
    }
    if (frame.type !== "ready") throw new Error("Orbit 后端握手类型无效");
    if (frame.version !== 1) throw new Error(`不支持的 Orbit 后端协议版本: ${String(frame.version)}`);
    if (typeof frame.url !== "string" || !isLoopbackDaemonUrl(frame.url)) {
      throw new Error("Orbit 后端握手地址不是本机 loopback");
    }
    return { url: frame.url };
  }

  private failLaunch(reason: string): void {
    this.failureReason = reason;
    this.connection = null;
    this.setStatus("failed");
  }

  private handleChildExit(
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (child !== this.child) return;
    this.child = null;
    if (this.stopping) return;
    this.connection = null;
    this.log(`orbit-backend exited (${signal ?? `code=${code}`})`);

    if (!this.readyOnce) {
      // The launch promise rejects through readReadyFrame; nothing to restart.
      return;
    }

    if (!this.autoRestarted) {
      this.autoRestarted = true;
      this.setStatus("disconnected");
      void this.start().catch(() => {
        // launch() records the failure reason and status.
      });
      return;
    }

    this.failureReason = `Orbit 后端已退出（${signal ?? `退出码 ${code}`}），请重试`;
    this.setStatus("failed");
  }

  private async shutdown(): Promise<void> {
    this.startPromise = null;
    this.connection = null;
    this.rejectReadyWaiters(new Error("Orbit 正在退出"));
    await this.stopChild();
    for (const cleanup of this.cleanupPaths.splice(0)) {
      fs.rmSync(cleanup, { recursive: true, force: true });
    }
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    await this.waitForChildExit(child);
  }

  private waitForChildExit(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let killed = false;
      const force = () => {
        if (killed) return;
        killed = true;
        this.signalChild(child, "SIGKILL");
        setTimeout(resolve, 250);
      };
      const timer = setTimeout(() => {
        this.signalChild(child, "SIGTERM");
        setTimeout(force, KILL_GRACE_MS);
      }, this.options.stopTimeoutMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin?.end();
      } catch {
        // The child may already be gone.
      }
    });
  }

  private signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (!pid) return;
    try {
      if (process.platform !== "win32") {
        process.kill(-pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    }
  }
}
