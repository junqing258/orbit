/** Types shared by the Electron main process, preload bridge, and renderer. */

export type EventEnvelope = {
  event: string;
  payload: unknown;
  seq: number;
};

export type BackendStatus = "starting" | "ready" | "disconnected" | "failed";

export interface DesktopTransport {
  rpc(cmd: string, args: Record<string, unknown>): Promise<unknown>;
  onEvent(listener: (event: EventEnvelope) => void): () => void;
  getBackendStatus(): Promise<BackendStatus>;
  onBackendStatus(listener: (status: BackendStatus) => void): () => void;
  /** Machine-readable failure reason while the backend is starting or failed. */
  getBackendError?(): Promise<string | null>;
  /** Explicit retry after a failed start or a second unexpected exit. */
  retryBackend?(): Promise<void>;
}

export type FileActionName =
  | "open"
  | "reveal"
  | "vscode"
  | "choose_app"
  | "save_as";

export interface FileActionInput {
  path: string;
  workspaceId: string | null;
  action: FileActionName;
}

export interface NativeDesktop {
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[]>;
  openExternal(url: string): Promise<void>;
  fileAction(input: FileActionInput): Promise<string | null>;
  /** Electron `webUtils.getPathForFile`; empty when no local path is available. */
  getPathForFile(file: File): string;
}

declare global {
  interface Window {
    orbitDesktopTransport?: DesktopTransport;
    orbitDesktopNative?: NativeDesktop;
  }
}

export function getDesktopTransport(): DesktopTransport | null {
  if (typeof window === "undefined") return null;
  return window.orbitDesktopTransport ?? null;
}

export function hasDesktopBridge(): boolean {
  return getDesktopTransport() !== null;
}

export function getDesktopNative(): NativeDesktop | null {
  if (typeof window === "undefined") return null;
  return window.orbitDesktopNative ?? null;
}

/** Electron's native bridge, or the Tauri plugins used during the transition. */
export function hasNativeDesktop(): boolean {
  if (getDesktopNative()) return true;
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
