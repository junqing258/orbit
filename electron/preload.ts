import {
  contextBridge,
  ipcRenderer,
  webUtils,
  type IpcRendererEvent,
} from "electron";
import type {
  BackendStatus,
  DesktopTransport,
  EventEnvelope,
  FileActionInput,
  NativeDesktop,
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

const native: NativeDesktop = {
  pickDirectory: () =>
    ipcRenderer.invoke("orbit:native", "pickDirectory") as Promise<string | null>,
  pickFiles: () =>
    ipcRenderer.invoke("orbit:native", "pickFiles") as Promise<string[]>,
  openExternal: (url) =>
    ipcRenderer.invoke("orbit:native", "openExternal", url) as Promise<void>,
  fileAction: (input: FileActionInput) =>
    ipcRenderer.invoke("orbit:native", "fileAction", input) as Promise<string | null>,
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
};

contextBridge.exposeInMainWorld("orbitDesktopNative", native);

/**
 * Minimal shell marker. Native dialog/shell operations are added in the
 * native-capability migration task.
 */
contextBridge.exposeInMainWorld("orbitDesktopShell", {
  isElectron: true,
  platform: process.platform,
  electronVersion: process.versions.electron,
});
