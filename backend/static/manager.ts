import fs from "node:fs";
import path from "node:path";

import type {
  LanCandidate,
  StaticServerSettings,
  StaticServerStatus,
  StaticSiteEntry,
} from "../types";
import { now } from "../util";
import {
  clearSites,
  defaultSitesDir,
  deleteSite,
  listSites,
  METADATA_FILENAME,
  publishLocalPath,
} from "./catalog";
import { resolveAdvertisedHost } from "./network";
import { RunningStaticServer } from "./server";

export interface StaticServerConfig {
  enabled: boolean;
  bindLan: boolean;
  port: number;
  rootDir: string | null;
  hostOverride: string | null;
  autoInjectPrompt: boolean;
}

export const DEFAULT_STATIC_SERVER_PORT = 18420;

export function toServerConfig(settings: StaticServerSettings): StaticServerConfig {
  return {
    enabled: settings.enabled,
    bindLan: settings.bindLan,
    port: settings.port,
    rootDir: settings.rootDir,
    hostOverride: settings.hostOverride,
    autoInjectPrompt: settings.autoInjectPrompt,
  };
}

export function defaultServerConfig(): StaticServerConfig {
  return {
    enabled: true,
    bindLan: true,
    port: DEFAULT_STATIC_SERVER_PORT,
    rootDir: null,
    hostOverride: null,
    autoInjectPrompt: true,
  };
}

export interface AgentStaticContext {
  rootDir: string;
  baseUrl: string;
  lanAvailable: boolean;
  developerInstructions: string;
  envOverrides: Record<string, string>;
}

interface ManagerInner {
  config: StaticServerConfig;
  running: RunningStaticServer | null;
  lastError: string | null;
}

export function buildAgentInstructions(
  rootDir: string,
  baseUrl: string,
  lanAvailable: boolean,
): string {
  const scope = lanAvailable
    ? "accessible across the local network (LAN)"
    : "accessible locally on this machine";
  return `[Orbit Built-in Static HTTP Server]
Orbit runs a built-in lightweight static HTTP server (${scope}).
- Writable static root directory: ${rootDir}
- Current base URL: ${baseUrl}
- Live metadata JSON (dotfile, not served over HTTP): ${rootDir}/${METADATA_FILENAME}

When the user asks you to generate a static HTML page, interactive prototype, dashboard, chart, or visual report for browser/LAN viewing:
1. Create a dedicated subdirectory under \`${rootDir}/<short-ascii-slug>/\` (e.g. \`sales-dashboard\`) and write \`index.html\` (plus any CSS/JS/SVG/image assets referenced via relative paths like \`./app.js\`).
2. Do NOT launch background \`python3 -m http.server\`, \`npx serve\`, or similar ad-hoc static servers for plain static HTML previews.
3. Directly return the clickable URL \`${baseUrl}/<short-ascii-slug>/\` in your final response (and if the user explicitly asked for the file inside the project workspace as well, write or copy it there too).`;
}

function writeMetadataFile(
  rootDir: string,
  baseUrl: string,
  port: number,
  lanAvailable: boolean,
): void {
  try {
    fs.writeFileSync(
      path.join(rootDir, METADATA_FILENAME),
      JSON.stringify(
        {
          baseUrl,
          port,
          lanAvailable,
          rootDir,
          updatedAt: now(),
        },
        null,
        2,
      ),
    );
  } catch {
    // Metadata is diagnostic only.
  }
}

export class StaticServerManager {
  private inner: ManagerInner;

  constructor(config: StaticServerConfig) {
    this.inner = { config, running: null, lastError: null };
  }

  static resolveRootDir(config: StaticServerConfig): string {
    const custom = config.rootDir?.trim();
    const target = custom && custom.length > 0 ? custom : defaultSitesDir();
    fs.mkdirSync(target, { recursive: true });
    try {
      return fs.realpathSync.native(target);
    } catch {
      return target;
    }
  }

  /** Starts, restarts, or stops the built-in server to match `config`. */
  async applyConfig(config: StaticServerConfig): Promise<StaticServerStatus> {
    this.inner.config = { ...config };
    this.inner.lastError = null;
    const previous = this.inner.running;
    this.inner.running = null;
    if (previous) await previous.stop();

    if (config.enabled) {
      let rootDir: string;
      try {
        rootDir = StaticServerManager.resolveRootDir(config);
      } catch (error) {
        this.inner.lastError = String(error);
        return this.status();
      }
      try {
        this.inner.running = await RunningStaticServer.start({
          rootDir,
          bindLan: config.bindLan,
          preferredPort: config.port,
        });
      } catch (error) {
        this.inner.lastError = String(error);
      }
    }
    return this.status();
  }

  async restart(): Promise<StaticServerStatus> {
    return this.applyConfig({ ...this.inner.config });
  }

  async shutdown(): Promise<void> {
    const running = this.inner.running;
    this.inner.running = null;
    if (running) await running.stop();
  }

  async status(): Promise<StaticServerStatus> {
    const config = this.inner.config;
    const resolved = await resolveAdvertisedHost(
      config.bindLan,
      config.hostOverride,
    );
    const running = this.inner.running;
    const rootDir = running
      ? running.rootDir
      : (() => {
          try {
            return StaticServerManager.resolveRootDir(config);
          } catch {
            return "sites";
          }
        })();

    let bindAddress: string | null = null;
    let port: number | null = null;
    let baseUrl: string | null = null;
    if (running) {
      port = running.port;
      bindAddress = running.boundAddress;
      baseUrl = `http://${resolved.host}:${running.port}`;
      writeMetadataFile(running.rootDir, baseUrl, running.port, resolved.lanAvailable);
    }

    return {
      enabled: config.enabled,
      running: Boolean(running),
      bindLan: config.bindLan,
      bindAddress,
      port,
      advertisedHost: resolved.host,
      baseUrl,
      lanAvailable: resolved.lanAvailable,
      candidates: resolved.candidates as LanCandidate[],
      rootDir,
      autoInjectPrompt: config.autoInjectPrompt,
      lastError: this.inner.lastError,
    };
  }

  async agentContext(): Promise<AgentStaticContext | null> {
    const status = await this.status();
    if (!status.enabled || !status.running || !status.autoInjectPrompt) {
      return null;
    }
    if (!status.baseUrl) return null;
    return {
      rootDir: status.rootDir,
      baseUrl: status.baseUrl,
      lanAvailable: status.lanAvailable,
      developerInstructions: buildAgentInstructions(
        status.rootDir,
        status.baseUrl,
        status.lanAvailable,
      ),
      envOverrides: {
        ORBIT_STATIC_DIR: status.rootDir,
        ORBIT_STATIC_BASE_URL: status.baseUrl,
      },
    };
  }

  async listSites(): Promise<StaticSiteEntry[]> {
    const status = await this.status();
    const baseUrl =
      status.baseUrl ??
      `http://${status.advertisedHost}:${status.port ?? DEFAULT_STATIC_SERVER_PORT}`;
    return listSites(status.rootDir, baseUrl);
  }

  async publishLocalPath(sourcePath: string): Promise<StaticSiteEntry> {
    let status = await this.status();
    if (!status.running) {
      status = await this.applyConfig({ ...this.inner.config, enabled: true });
    }
    if (!status.baseUrl) {
      throw new Error(
        status.lastError ?? "静态预览服务未启动",
      );
    }
    return publishLocalPath(status.rootDir, sourcePath, status.baseUrl);
  }

  async deleteSite(slug: string): Promise<void> {
    const status = await this.status();
    deleteSite(status.rootDir, slug);
  }

  async clearSites(): Promise<number> {
    const status = await this.status();
    return clearSites(status.rootDir);
  }
}
