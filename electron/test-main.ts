import { app } from "electron";

import { startDesktop } from "./app";
import { setDialogResultsProvider } from "./native";
import { DaemonSupervisor } from "./supervisor";

interface DialogResults {
  directory?: string | null;
  files?: string[];
  savePath?: string | null;
  application?: string | null;
}

async function main(): Promise<void> {
  if (process.env.ORBIT_E2E !== "1") {
    console.error("electron/test-main.ts is test-only and requires ORBIT_E2E=1");
    app.quit();
    return;
  }

  const repoRoot = process.env.ORBIT_E2E_REPO_ROOT ?? process.cwd();
  const supervisor = new DaemonSupervisor({
    isPackaged: false,
    resourcesPath: process.resourcesPath,
    appPath: repoRoot,
    dataDir: process.env.ORBIT_E2E_DATA_DIR,
    env: process.env,
    log: (message) => console.error(`[orbit-backend] ${message}`),
  });

  const session = await startDesktop({ supervisor, runtime: supervisor });
  if (!session) return;

  const rpc = <T>(cmd: string, args: Record<string, unknown> = {}) =>
    session.transport.rpc(cmd, args) as Promise<T>;

  const control = {
    supervisor,
    transport: session.transport,

    setDialogResults(results: DialogResults) {
      setDialogResultsProvider(() => results);
    },

    async configureMockCodex(codexPath: string) {
      const settings = await rpc<Record<string, unknown>>("settings_get");
      const staticServer = (settings.staticServer ?? {}) as Record<string, unknown>;
      await rpc("settings_update", {
        settings: {
          ...settings,
          codexPath,
          defaultProviderId: null,
          defaultModel: "gpt-5.3-codex",
          staticServer: { ...staticServer, enabled: false },
        },
      });
    },

    seedWorkspace(rootPath: string, name?: string) {
      return rpc("workspace_add", { rootPath, name: name ?? null });
    },

    seedSession(workspaceId: string, title: string) {
      return rpc("session_create", {
        workspaceId,
        title,
        providerId: null,
        model: "gpt-5.3-codex",
      });
    },

    killDaemon() {
      supervisor.killForTest();
    },

    restartDaemon() {
      return supervisor.retry();
    },

    rpc(cmd: string, args: Record<string, unknown> = {}) {
      return rpc(cmd, args);
    },

    getBackendStatus() {
      // The renderer observes the shared transport, which is what governs
      // whether a send can succeed. The supervisor can be ready a moment
      // before its status broadcast reaches the page.
      return session.transport.getStatus();
    },

    getBackendError() {
      return supervisor.getFailureReason();
    },

    getDaemonPid() {
      return supervisor.getDaemonPid();
    },
  };

  (globalThis as Record<string, unknown>).__orbitTestControl = control;
}

void main().catch((error) => {
  console.error("orbit desktop test main failed", error);
  app.quit();
});
