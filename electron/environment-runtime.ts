import type { BackendStatus } from "../src/lib/ipc/desktop-contract";
import type { BackendRuntime, DaemonConnection } from "./daemon";

/**
 * Task 3 bridge runtime: connects Electron main to an explicitly configured
 * local daemon (`ORBIT_DAEMON_URL` / `ORBIT_DAEMON_TOKEN`). Task 4 replaces
 * this with the daemon supervisor, which owns the child process lifecycle.
 */
export function createEnvironmentRuntime(
  env: NodeJS.ProcessEnv = process.env,
): BackendRuntime {
  const url = env.ORBIT_DAEMON_URL?.trim().replace(/\/+$/, "") ?? "";
  const token = env.ORBIT_DAEMON_TOKEN?.trim() ?? "";
  const connection: DaemonConnection | null =
    url && token ? { url, token, generation: 1 } : null;
  const status: BackendStatus = connection ? "ready" : "failed";
  const listeners = new Set<(status: BackendStatus) => void>();

  return {
    getStatus: () => status,
    getConnection: () => connection,
    waitUntilReady: async () => {
      if (connection) return connection;
      throw new Error("未配置 ORBIT_DAEMON_URL 与 ORBIT_DAEMON_TOKEN");
    },
    onStatus: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
