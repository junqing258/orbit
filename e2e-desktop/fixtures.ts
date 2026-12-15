import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

import { startMockLlm, type MockLlmServer } from "../testkit/mock-llm-server";

const REPO_ROOT = process.cwd();
const TEST_MAIN = path.join(REPO_ROOT, "e2e-dist", "test-main.cjs");
const INPUT_PLACEHOLDER = "和 Orbit 一起工作";

export interface DialogResults {
  directory?: string | null;
  files?: string[];
  savePath?: string | null;
  application?: string | null;
}

interface DesktopControl {
  setDialogResults(results: DialogResults): void;
  seedWorkspace(
    rootPath: string,
    name?: string,
  ): Promise<{ id: string; name: string; rootPath: string }>;
  seedSession(
    workspaceId: string,
    title: string,
  ): Promise<{ id: string; workspaceId: string; title: string }>;
  killDaemon(): void;
  restartDaemon(): Promise<void>;
  getBackendStatus(): string;
  getBackendError(): string | null;
  getDaemonPid(): number | null;
  rpc(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

function baseEnv(
  homeDir: string,
  dataDir: string,
  userDataDir: string,
): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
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
  return {
    ...env,
    HOME: homeDir,
    ORBIT_E2E: "1",
    ORBIT_E2E_REPO_ROOT: REPO_ROOT,
    ORBIT_E2E_DATA_DIR: dataDir,
    ORBIT_ELECTRON_USER_DATA: userDataDir,
    ORBIT_ELECTRON_FORCE_PROD: "1",
  };
}

async function controlCall<T>(
  app: ElectronApplication,
  method: keyof DesktopControl,
  args: unknown[] = [],
): Promise<T> {
  return app.evaluate(
    async (_electron, payload) => {
      const control = (globalThis as Record<string, unknown>)
        .__orbitTestControl as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      if (!control) throw new Error("Orbit test control is not ready");
      return (await control[payload.method](...payload.args)) as T;
    },
    { method, args },
  ) as Promise<T>;
}

async function waitForControl(app: ElectronApplication): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const ready = await app.evaluate(
        () => Boolean((globalThis as Record<string, unknown>).__orbitTestControl),
      );
      if (ready) return;
    } catch {
      // The main process may still be booting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Orbit Electron test control did not start");
}

export class DesktopHarness {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly dataDir: string;
  readonly userDataDir: string;
  readonly mockBaseUrl: string;
  app!: ElectronApplication;
  page!: Page;
  private readonly mock: MockLlmServer;

  private constructor(rootDir: string, mock: MockLlmServer) {
    this.rootDir = rootDir;
    this.homeDir = path.join(rootDir, "home");
    this.dataDir = path.join(rootDir, "data");
    this.userDataDir = path.join(rootDir, "userData");
    this.mock = mock;
    this.mockBaseUrl = mock.baseUrl;
    for (const directory of [this.homeDir, this.dataDir, this.userDataDir]) {
      fs.mkdirSync(directory, { recursive: true });
    }
  }

  static async create(): Promise<DesktopHarness> {
    for (const binary of [TEST_MAIN]) {
      if (!fs.existsSync(binary)) {
        throw new Error(`缺少 Electron 测试构建：${binary}，请先运行 global setup`);
      }
    }
    const mock = await startMockLlm();
    const harness = new DesktopHarness(
      fs.mkdtempSync(path.join(os.tmpdir(), "orbit-desktop-e2e-")),
      mock,
    );
    await harness.launch();
    await harness.configureProvider();
    return harness;
  }

  /** Environment for a second app instance sharing this test's directories. */
  instanceEnv(): Record<string, string> {
    return this.env();
  }

  private env() {
    return baseEnv(this.homeDir, this.dataDir, this.userDataDir);
  }

  async launch(): Promise<void> {
    this.app = await electron.launch({
      args: [TEST_MAIN],
      env: this.env(),
      timeout: 60_000,
    });
    this.page = await this.app.firstWindow();
    await this.page.waitForLoadState("domcontentloaded");
    await expect(this.page.getByPlaceholder(INPUT_PLACEHOLDER)).toBeVisible({
      timeout: 30_000,
    });
    await waitForControl(this.app);
  }

  async configureProvider(): Promise<void> {
    const db = new DatabaseSync(path.join(this.dataDir, "orbit.db"));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare(
        `INSERT OR REPLACE INTO providers (
           id, name, source, agent_type, base_url, credential_ref,
           default_model, config_version, enabled, extra_json, updated_at
         ) VALUES (?, ?, 'custom', 'codex', ?, NULL, ?, 'mock-v1', 1, ?, ?)`,
      ).run(
        "mock",
        "Mock Provider",
        this.mockBaseUrl,
        "mock-model",
        JSON.stringify({
          apiFormat: "openai-responses",
          authMode: "bearer",
          models: [
            {
              id: "mock-model",
              displayName: "Mock Model",
              reasoningLevels: ["low", "medium", "high"],
              contextWindow: 128000,
              autoCompactTokenLimit: null,
            },
          ],
        }),
        Date.now(),
      );
    } finally {
      db.close();
    }
    const settings = await this.rpc<Record<string, unknown>>("settings_get");
    const staticServer = (settings.staticServer ?? {}) as Record<string, unknown>;
    const kernel = (settings.kernel ?? {}) as Record<string, unknown>;
    await this.rpc("settings_update", {
      settings: {
        ...settings,
        defaultProviderId: "mock",
        defaultModel: "mock-model",
        staticServer: { ...staticServer, enabled: false },
        kernel: { ...kernel, progressUpdates: false },
      },
    });
  }

  async setDialogResults(results: DialogResults): Promise<void> {
    await controlCall<void>(this.app, "setDialogResults", [results]);
  }

  async seedWorkspace(
    name = "orbit",
  ): Promise<{ id: string; name: string; rootPath: string }> {
    const rootPath = this.makeDirectory(name);
    return controlCall(this.app, "seedWorkspace", [rootPath, name]);
  }

  seedSession(
    workspaceId: string,
    title = "初始研发会话",
  ): Promise<{ id: string; workspaceId: string; title: string }> {
    return controlCall(this.app, "seedSession", [workspaceId, title]);
  }

  rpc<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    return controlCall(this.app, "rpc", [cmd, args]);
  }

  async backendStatus(): Promise<string> {
    return controlCall(this.app, "getBackendStatus");
  }

  async backendError(): Promise<string | null> {
    return controlCall(this.app, "getBackendError");
  }

  async daemonPid(): Promise<number | null> {
    return controlCall(this.app, "getDaemonPid");
  }

  async killDaemon(): Promise<void> {
    await controlCall(this.app, "killDaemon");
  }

  async restartDaemon(): Promise<void> {
    await controlCall(this.app, "restartDaemon");
  }

  makeDirectory(name: string): string {
    const directory = path.join(this.rootDir, "workspaces", name);
    fs.mkdirSync(directory, { recursive: true });
    return directory;
  }

  /** Close the app and launch again against the same data/user directories. */
  async relaunch(): Promise<void> {
    await this.close();
    await this.launch();
    await this.configureProvider();
  }

  /** Launch a second Electron process against the same userData directory. */
  async launchSecondInstance(): Promise<{
    code: number | null;
    timedOut: boolean;
  }> {
    const electronBinary = path.join(REPO_ROOT, "node_modules", ".bin", "electron");
    const child = spawn(electronBinary, [TEST_MAIN], {
      env: this.env(),
      stdio: "ignore",
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve({ code: null, timedOut: true });
      }, 15_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, timedOut: false });
      });
    });
  }

  /** Crash the Electron main process without running the quit cleanup. */
  async crashMain(): Promise<void> {
    const app = this.app;
    if (!app) return;
    const closed = new Promise<void>((resolve) => {
      app.once("close", () => resolve());
    });
    this.app = undefined as unknown as ElectronApplication;
    await app
      .evaluate(() => {
        process.kill(process.pid, "SIGKILL");
      })
      .catch(() => {});
    await Promise.race([
      closed,
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
  }

  async close(): Promise<void> {
    if (!this.app) return;
    const app = this.app;
    this.app = undefined as unknown as ElectronApplication;
    try {
      await app.close();
    } catch {
      // The app may have already exited after a crash scenario.
    }
  }

  async dispose(): Promise<void> {
    await this.close();
    await this.mock.close().catch(() => undefined);
    fs.rmSync(this.rootDir, { recursive: true, force: true });
  }
}

export const test = base.extend<{ desktop: DesktopHarness; page: Page }>({
  desktop: async ({}, use) => {
    const desktop = await DesktopHarness.create();
    try {
      await use(desktop);
    } finally {
      await desktop.dispose();
    }
  },
  page: async ({ desktop }, use) => {
    await use(desktop.page);
  },
});

export { expect };
