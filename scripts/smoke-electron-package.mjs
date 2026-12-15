import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { _electron as electron } from "@playwright/test";
import { startMockLlm } from "../testkit/mock-llm-server.ts";

const ROOT = process.cwd();
const INPUT = "和 Orbit 一起工作";

function findApp() {
  const explicit = process.argv[2];
  if (explicit) return explicit;
  const out = path.join(ROOT, "out");
  for (const entry of fs.readdirSync(out)) {
    const candidate = path.join(out, entry, "Orbit.app");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未找到 Orbit.app，请先运行 pnpm electron:build");
}

function rssKb(pid) {
  try {
    return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim());
  } catch {
    return null;
  }
}

function daemonPid(appPath) {
  const output = execFileSync("ps", ["-axo", "pid=,command="]).toString();
  const backend = path.join(appPath, "Contents", "Resources", "backend.cjs");
  for (const line of output.split("\n")) {
    if (line.includes(backend)) {
      return Number(line.trim().split(/\s+/)[0]);
    }
  }
  return null;
}

const appPath = findApp();
const binary = path.join(appPath, "Contents", "MacOS", "Orbit");
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-package-smoke-"));
const home = path.join(rootDir, "home");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(home, "electron-user-data"), { recursive: true });
const workspaceDir = path.join(rootDir, "workspace");
fs.mkdirSync(workspaceDir, { recursive: true });

const env = { ...process.env };
for (const key of ["ORBIT_DAEMON_URL", "ORBIT_DAEMON_TOKEN", "ORBIT_DAEMON_DATA_DIR"]) {
  delete env[key];
}
Object.assign(env, {
  HOME: home,
  ORBIT_ELECTRON_USER_DATA: path.join(home, "electron-user-data"),
});

const mock = await startMockLlm();
const startedAt = Date.now();
const app = await electron.launch({
  executablePath: binary,
  args: [],
  env,
  timeout: 60_000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.getByPlaceholder(INPUT).waitFor({ state: "visible", timeout: 30_000 });
const startupMs = Date.now() - startedAt;

const info = await page.evaluate(async () => {
  const transport = window.orbitDesktopTransport;
  let status = "missing";
  for (let attempt = 0; attempt < 60 && transport; attempt += 1) {
    status = await transport.getBackendStatus();
    if (status === "ready" || status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return {
    title: document.title,
    productionRenderer: location.protocol,
    hasTransport: Boolean(transport),
    deploymentDaemon: window.__ORBIT_DAEMON__ ?? null,
    status,
  };
});
if (info.status !== "ready") throw new Error(`后端未就绪: ${JSON.stringify(info)}`);

const orbitDataDir = path.join(home, "Library", "Application Support", "Orbit");
{
  const db = new DatabaseSync(path.join(orbitDataDir, "orbit.db"));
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
      mock.baseUrl,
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
}

const workspace = await page.evaluate(async (rootPath) => {
  const transport = window.orbitDesktopTransport;
  const settings = await transport.rpc("settings_get", {});
  const kernel = (settings.kernel ?? {});
  await transport.rpc("settings_update", {
    settings: {
      ...settings,
      defaultProviderId: "mock",
      defaultModel: "mock-model",
      staticServer: { ...(settings.staticServer ?? {}), enabled: false },
      kernel: { ...kernel, progressUpdates: false },
    },
  });
  return transport.rpc("workspace_add", { rootPath, name: "打包冒烟项目" });
}, workspaceDir);

const session = await page.evaluate(async (workspaceId) => {
  const transport = window.orbitDesktopTransport;
  return transport.rpc("session_create", {
    workspaceId,
    title: "打包冒烟会话",
    providerId: "mock",
    model: "mock-model",
  });
}, workspace.id);

const rejectedTestRoute = await page.evaluate(async () => {
  try {
    await window.orbitDesktopTransport.rpc("test_emit", { event: "x", payload: {} });
    return false;
  } catch {
    return true;
  }
});

await page.reload();
await page.getByText("打包冒烟会话").first().waitFor({ state: "visible", timeout: 15_000 });

await page.getByPlaceholder(INPUT).fill("[REPLY]打包版本的流式回复");
await page.getByRole("button", { name: "发送", exact: true }).click();
await page.getByText("打包版本的流式回复", { exact: true }).waitFor({
  state: "visible",
  timeout: 15_000,
});

const mainPid = await app.evaluate(() => process.pid);
const daemon = daemonPid(appPath);
const mainRss = rssKb(mainPid);
const daemonRss = daemon ? rssKb(daemon) : null;
const appSizeMb = Number(
  execFileSync("du", ["-sk", appPath]).toString().trim().split(/\s+/)[0],
) / 1024;

console.log(
  JSON.stringify(
    {
      appPath,
      startupMs,
      appSizeMb: Math.round(appSizeMb * 10) / 10,
      mainRssKb: mainRss,
      daemonRssKb: daemonRss,
      daemonPid: daemon,
      testRouteRejected: rejectedTestRoute,
      ...info,
      workspaceId: workspace.id,
      sessionId: session.id,
    },
    null,
    2,
  ),
);

await app.close();
await mock.close().catch(() => undefined);
const deadline = Date.now() + 10_000;
while (daemonPid(appPath) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
}
if (daemonPid(appPath)) throw new Error("退出后 Orbit 后端进程仍在运行");
fs.rmSync(rootDir, { recursive: true, force: true });
