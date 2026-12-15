import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { _electron as electron } from "@playwright/test";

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

async function daemonRpc(url, token, cmd, args = {}) {
  const response = await fetch(`${url}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ cmd, args }),
  });
  const body = await response.json();
  if (!body.ok) throw new Error(`${cmd}: ${body.error}`);
  return body.data;
}

/**
 * Rollback reader: prefer the backend embedded in a signed old Electron+Rust
 * package (`ORBIT_OLD_ELECTRON_APP`). When unset, the current TypeScript
 * backend is used for a schema-level readability check.
 */
function rollbackReader() {
  const oldApp = process.env.ORBIT_OLD_ELECTRON_APP?.trim();
  if (oldApp) {
    const daemon = path.join(oldApp, "Contents", "Resources", "orbit-daemon");
    if (!fs.existsSync(daemon)) {
      throw new Error(`旧安装包缺少 orbit-daemon: ${daemon}`);
    }
    return { command: daemon, prefix: [], label: "old-electron-rust" };
  }
  return {
    command: process.execPath,
    prefix: [path.join(ROOT, "dist-electron", "backend.cjs")],
    label: "typescript-backend",
  };
}

async function runBackend(home, dataDir, action) {
  const port = 45991;
  const token = "upgrade-verify-token";
  const reader = rollbackReader();
  const child = spawn(
    reader.command,
    [...reader.prefix, "--port", String(port), "--token", token, "--data-dir", dataDir],
    {
      env: {
        ...process.env,
        HOME: home,
        ORBIT_ELECTRON_USER_DATA: path.join(home, "electron-user-data"),
        CODEX_HOME: path.join(home, ".codex"),
        ORBIT_NATIVE_HELPER_DIR: path.join(
          ROOT,
          "native",
          "macos",
          "bin",
        ),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  try {
    const deadline = Date.now() + 5000;
    while (!stdout.includes("listening")) {
      if (child.exitCode !== null) throw new Error(`daemon exited: ${stderr}`);
      if (Date.now() > deadline) throw new Error("daemon not ready");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await action(`http://127.0.0.1:${port}`, token);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

const appPath = findApp();
const home = process.argv[3] ?? fs.mkdtempSync(path.join(os.tmpdir(), "orbit-upgrade-"));
const dataDir = path.join(home, "Library", "Application Support", "Orbit");
fs.mkdirSync(path.join(home, "electron-user-data"), { recursive: true });
if (!fs.existsSync(path.join(dataDir, "orbit.db"))) {
  throw new Error(`缺少升级夹具数据库: ${dataDir}。请先用 daemon 在相同 HOME 下创建数据`);
}

const env = { ...process.env, HOME: home };
for (const key of ["ORBIT_DAEMON_URL", "ORBIT_DAEMON_TOKEN", "ORBIT_DAEMON_DATA_DIR"]) {
  delete env[key];
}

const app = await electron.launch({
  executablePath: path.join(appPath, "Contents", "MacOS", "Orbit"),
  args: [],
  env,
  timeout: 60_000,
});
const page = await app.firstWindow();
await page.waitForLoadState("domcontentloaded");
await page.getByPlaceholder(INPUT).waitFor({ state: "visible", timeout: 30_000 });

const upgraded = await page.evaluate(async () => {
  const transport = window.orbitDesktopTransport;
  const status = await transport.getBackendStatus();
  const workspaces = await transport.rpc("workspace_list", {});
  return { status, workspaces, deploymentDaemon: window.__ORBIT_DAEMON__ ?? null };
});
if (upgraded.status !== "ready") throw new Error("Electron backend not ready");
if (upgraded.deploymentDaemon) throw new Error("deployment daemon credentials leaked");

await page.getByText("旧版 Tauri 会话").first().waitFor({ state: "visible", timeout: 15_000 });
await page.getByText("旧版历史回复", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });

// Write a new Electron-era session, then read it back through the Rust backend
// that the Tauri shell also embeds (schema-level rollback compatibility).
await page.getByPlaceholder(INPUT).fill("[REPLY]Electron 新版回复");
await page.getByRole("button", { name: "发送", exact: true }).click();
await page.getByText("Electron 新版回复", { exact: true }).waitFor({
  state: "visible",
  timeout: 15_000,
});
await app.close();

const rollback = await runBackend(home, dataDir, async (url, token) => {
  const workspaces = await daemonRpc(url, token, "workspace_list");
  const sessions = await daemonRpc(url, token, "session_list", {
    workspaceId: workspaces[0].id,
    includeArchived: false,
  });
  const titles = [];
  for (const session of sessions) {
    const messages = await daemonRpc(url, token, "session_get_messages", {
      sessionId: session.id,
      limit: 100,
    });
    titles.push({
      title: session.title,
      texts: messages.map((message) => message.content.text),
    });
  }
  return titles;
});

const oldSession = rollback.find((session) => session.title === "旧版 Tauri 会话");
const electronTexts = rollback.flatMap((session) => session.texts);
if (!oldSession) throw new Error("回退读取时丢失旧版会话");
if (!electronTexts.includes("旧版历史回复")) throw new Error("回退读取时丢失旧版消息");
if (!electronTexts.includes("Electron 新版回复")) throw new Error("回退读取时丢失 Electron 新消息");

console.log(
  JSON.stringify(
    {
      appPath,
      home,
      upgradedStatus: upgraded.status,
      seededWorkspaces: upgraded.workspaces.length,
      rollbackReader: rollbackReader().label,
      rollbackSessions: rollback.map((session) => session.title),
      rollbackHasOldMessage: electronTexts.includes("旧版历史回复"),
      rollbackHasNewMessage: electronTexts.includes("Electron 新版回复"),
    },
    null,
    2,
  ),
);
