import {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  session,
  type IpcMainInvokeEvent,
  type WebFrameMain,
} from "electron";
import fs from "node:fs/promises";
import path from "node:path";

import type { EventEnvelope } from "../src/lib/ipc/desktop-contract";
import { DaemonTransport, type BackendRuntime } from "./daemon";
import { createNativeAdapter, normalizeExternalUrl } from "./native";
import { isPermissionGranted } from "./permissions";
import { isAllowedRpcCommand } from "./rpc-allowlist";
import { DaemonSupervisor } from "./supervisor";
import {
  APP_ORIGIN,
  APP_SCHEME,
  contentTypeForPath,
  developmentCsp,
  PRODUCTION_CSP,
  resolveAppAssetPath,
} from "./url-policy";

const DEFAULT_DEV_URL = "http://127.0.0.1:1420";
const QUIT_TIMEOUT_MS = 6_000;

/** Renderer build output, resolved from the compiled main entry. */
const RENDERER_DIST = path.resolve(__dirname, "..", "dist");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");

export interface DesktopDependencies {
  runtime?: BackendRuntime;
  supervisor?: DaemonSupervisor;
}

export interface DesktopSession {
  transport: DaemonTransport;
  runtime: BackendRuntime;
  supervisor: DaemonSupervisor | null;
}

function useProduction(): boolean {
  return app.isPackaged || process.env.ORBIT_ELECTRON_FORCE_PROD === "1";
}

function devServerUrl(): string {
  return process.env.ORBIT_ELECTRON_DEV_URL?.trim() || DEFAULT_DEV_URL;
}

function isTrustedPageUrl(target: string): boolean {
  try {
    const url = new URL(target);
    if (useProduction()) {
      // Custom schemes report origin "null" in the WHATWG parser, so compare
      // the registered app scheme and host instead.
      return url.protocol === `${APP_SCHEME}:` && url.hostname === "orbit";
    }
    return url.origin === new URL(devServerUrl()).origin;
  } catch {
    return false;
  }
}

function installProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const filePath = resolveAppAssetPath(request.url, RENDERER_DIST);
    if (!filePath) return new Response("Not Found", { status: 404 });
    let body: Buffer;
    try {
      body = await fs.readFile(filePath);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    const isIndex = path.basename(filePath) === "index.html";
    const headers: Record<string, string> = {
      "Content-Type": contentTypeForPath(filePath),
      "Content-Security-Policy": PRODUCTION_CSP,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": isIndex
        ? "no-store"
        : "public, max-age=31536000, immutable",
    };
    const bodyBytes = new Uint8Array(body.byteLength);
    bodyBytes.set(body);
    return new Response(
      request.method === "HEAD" ? null : bodyBytes,
      { headers },
    );
  });
}

function configureDevCsp() {
  const devUrl = devServerUrl();
  const csp = developmentCsp(new URL(devUrl).origin);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp],
      },
    });
  });
}

function hardenSession() {
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionCheckHandler(
    (contents, permission, _requestingOrigin, details) => {
      const requestingUrl = details.requestingUrl ?? contents?.getURL();
      return isPermissionGranted(permission, requestingUrl, isTrustedPageUrl);
    },
  );
  defaultSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      const requestingUrl = details.requestingUrl || contents.getURL();
      callback(isPermissionGranted(permission, requestingUrl, isTrustedPageUrl));
    },
  );
}

async function createWindow(): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Orbit — Coding Agent Workbench",
    backgroundColor: "#f5f5f4",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    ...(process.platform === "darwin"
      ? { trafficLightPosition: { x: 16, y: 20 } }
      : {}),
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (!isTrustedPageUrl(target)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, target) => {
    if (!isTrustedPageUrl(target)) event.preventDefault();
  });

  window.once("ready-to-show", () => window.show());

  const target = useProduction() ? `${APP_ORIGIN}/index.html` : devServerUrl();
  await window.loadURL(target);
  return window;
}

function focusExistingWindow(): void {
  const [window] = BrowserWindow.getAllWindows();
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  const frame: WebFrameMain | null = event.senderFrame;
  if (!frame || frame.parent !== null) {
    throw new Error("不受信任的请求来源");
  }
  if (!isTrustedPageUrl(frame.url)) {
    throw new Error("不受信任的请求来源");
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  }
}

function registerIpcHandlers(
  transport: DaemonTransport,
  supervisor: DaemonSupervisor | null,
  native: ReturnType<typeof createNativeAdapter>,
): void {
  ipcMain.handle(
    "orbit:rpc",
    async (event, cmd: unknown, args: unknown): Promise<unknown> => {
      assertTrustedSender(event);
      if (typeof cmd !== "string" || !isAllowedRpcCommand(cmd)) {
        throw new Error(`未知业务命令: ${String(cmd)}`);
      }
      if (
        args !== undefined &&
        args !== null &&
        (typeof args !== "object" || Array.isArray(args))
      ) {
        throw new Error("请求参数必须是对象");
      }
      return transport.rpc(cmd, (args ?? {}) as Record<string, unknown>);
    },
  );

  ipcMain.handle("orbit:backend-status", (event) => {
    assertTrustedSender(event);
    return transport.getStatus();
  });

  ipcMain.handle("orbit:backend-error", (event) => {
    assertTrustedSender(event);
    return supervisor?.getFailureReason() ?? null;
  });

  ipcMain.handle("orbit:backend-retry", async (event) => {
    assertTrustedSender(event);
    if (!supervisor) throw new Error("当前模式不支持重试后端");
    await supervisor.retry();
  });

  ipcMain.handle(
    "orbit:native",
    async (event, operation: unknown, payload: unknown): Promise<unknown> => {
      assertTrustedSender(event);
      switch (operation) {
        case "pickDirectory":
          return native.pickDirectory();
        case "pickFiles":
          return native.pickFiles();
        case "openExternal":
          return native.openExternal(normalizeExternalUrl(String(payload)));
        case "fileAction":
          return native.fileAction(payload as never);
        default:
          throw new Error(`未知原生操作: ${String(operation)}`);
      }
    },
  );
}

function configureUserData(): void {
  app.setName("Orbit");
  // Tests and side-by-side development instances can isolate the shell cache.
  // A packaged app without this override keeps the shared Orbit directory.
  const configured = process.env.ORBIT_ELECTRON_USER_DATA?.trim();
  if (configured) {
    app.setPath("userData", configured);
    return;
  }
  if (!app.isPackaged) {
    app.setPath("userData", path.join(app.getPath("appData"), "Orbit Electron Dev"));
  }
}

function installQuitHandler(
  transport: DaemonTransport,
  supervisor: DaemonSupervisor | null,
): void {
  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    transport.stop();
    const stop = supervisor ? supervisor.stop() : Promise.resolve();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      app.quit();
    };
    setTimeout(finish, QUIT_TIMEOUT_MS);
    void stop.then(finish, finish);
  });
}

export async function startDesktop(
  dependencies: DesktopDependencies = {},
): Promise<DesktopSession | null> {
  configureUserData();

  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return null;
  }
  app.on("second-instance", () => focusExistingWindow());

  await app.whenReady();
  hardenSession();
  installProtocol();
  if (!useProduction()) configureDevCsp();

  const supervisor =
    dependencies.supervisor ??
    (dependencies.runtime
      ? null
      : new DaemonSupervisor({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
          log: (message) => console.error(`[orbit-backend] ${message}`),
        }));
  const runtime = dependencies.runtime ?? supervisor;
  if (!runtime) throw new Error("缺少后端运行时");

  const transport = new DaemonTransport({ runtime });
  const native = createNativeAdapter({
    rpc: (cmd, args) => transport.rpc(cmd, args),
  });
  transport.onEvent((envelope: EventEnvelope) =>
    broadcast("orbit:event", envelope),
  );
  transport.onStatus((status) => broadcast("orbit:backend-status-changed", status));
  registerIpcHandlers(transport, supervisor, native);

  transport.start();
  // Start the daemon concurrently with window creation so the renderer can
  // show a startup/failure state instead of waiting for a blank process.
  if (supervisor) {
    void supervisor.start().catch((error) => {
      console.error(
        `[orbit-backend] ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  await createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    } else {
      focusExistingWindow();
    }
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  installQuitHandler(transport, supervisor);

  return { transport, runtime, supervisor };
}
