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
import { createEnvironmentRuntime } from "./environment-runtime";
import { isAllowedRpcCommand } from "./rpc-allowlist";
import {
  APP_ORIGIN,
  APP_SCHEME,
  contentTypeForPath,
  developmentCsp,
  PRODUCTION_CSP,
  resolveAppAssetPath,
} from "./url-policy";

const DEFAULT_DEV_URL = "http://127.0.0.1:1420";

/** Renderer build output, resolved from the compiled main entry (`dist-electron/`). */
const RENDERER_DIST = path.resolve(__dirname, "..", "dist");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");

export interface DesktopDependencies {
  runtime?: BackendRuntime;
}

export interface DesktopSession {
  transport: DaemonTransport;
  runtime: BackendRuntime;
}

function devServerUrl(): string {
  return process.env.ORBIT_ELECTRON_DEV_URL?.trim() || DEFAULT_DEV_URL;
}

function trustedOrigin(): string {
  return app.isPackaged ? APP_ORIGIN : new URL(devServerUrl()).origin;
}

function isTrustedPageUrl(target: string): boolean {
  try {
    return new URL(target).origin === trustedOrigin();
  } catch {
    return false;
  }
}

function isAllowedNavigation(target: string): boolean {
  return isTrustedPageUrl(target);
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
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
}

async function createWindow(): Promise<BrowserWindow> {
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "Orbit — Coding Agent Workbench",
    backgroundColor: "#f5f5f4",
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
    if (!isAllowedNavigation(target)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, target) => {
    if (!isAllowedNavigation(target)) event.preventDefault();
  });

  window.once("ready-to-show", () => window.show());

  const target = app.isPackaged ? `${APP_ORIGIN}/index.html` : devServerUrl();
  await window.loadURL(target);
  return window;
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

function registerIpcHandlers(transport: DaemonTransport): void {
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
}

export async function startDesktop(
  dependencies: DesktopDependencies = {},
): Promise<DesktopSession> {
  app.setName("Orbit");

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

  await app.whenReady();
  hardenSession();
  installProtocol();
  if (!app.isPackaged) configureDevCsp();

  const runtime = dependencies.runtime ?? createEnvironmentRuntime();
  const transport = new DaemonTransport({ runtime });
  transport.onEvent((envelope: EventEnvelope) =>
    broadcast("orbit:event", envelope),
  );
  transport.onStatus((status) => broadcast("orbit:backend-status-changed", status));
  registerIpcHandlers(transport);

  await createWindow();
  transport.start();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => transport.stop());

  return { transport, runtime };
}

