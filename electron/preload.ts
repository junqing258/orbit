import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  BackendStatus,
  DesktopTransport,
  EventEnvelope,
} from "../src/lib/ipc/desktop-contract";

const transport: DesktopTransport = {
  rpc: (cmd, args) => ipcRenderer.invoke("orbit:rpc", cmd, args),
  onEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, envelope: EventEnvelope) => {
      listener(envelope);
    };
    ipcRenderer.on("orbit:event", handler);
    return () => {
      ipcRenderer.removeListener("orbit:event", handler);
    };
  },
  getBackendStatus: () =>
    ipcRenderer.invoke("orbit:backend-status") as Promise<BackendStatus>,
  onBackendStatus: (listener) => {
    const handler = (_event: IpcRendererEvent, status: BackendStatus) => {
      listener(status);
    };
    ipcRenderer.on("orbit:backend-status-changed", handler);
    return () => {
      ipcRenderer.removeListener("orbit:backend-status-changed", handler);
    };
  },
  getBackendError: () =>
    ipcRenderer.invoke("orbit:backend-error") as Promise<string | null>,
  retryBackend: () => ipcRenderer.invoke("orbit:backend-retry") as Promise<void>,
};

contextBridge.exposeInMainWorld("orbitDesktopTransport", transport);

/**
 * Minimal shell marker. Native dialog/shell operations are added in the
 * native-capability migration task.
 */
contextBridge.exposeInMainWorld("orbitDesktopShell", {
  isElectron: true,
  platform: process.platform,
  electronVersion: process.versions.electron,
});
