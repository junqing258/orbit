import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const DEV_HOST = "127.0.0.1";
const DEV_PORT = 1420;
const DEV_URL = `http://${DEV_HOST}:${DEV_PORT}`;

const children = new Set();

function stopChildren() {
  for (const child of children) {
    if (!child.killed) child.kill("SIGTERM");
  }
}

process.on("exit", stopChildren);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopChildren();
    process.exit(130);
  });
}

function run(command, args, env) {
  const child = spawn(command, args, {
    cwd: root,
    env,
    stdio: "inherit",
  });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function waitForServer(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const request = http.get(url, (response) => {
        response.resume();
        resolve();
      });
      request.on("error", () => {
        if (Date.now() > deadline) {
          reject(new Error(`Vite dev server did not start at ${url}`));
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

const env = {
  ...process.env,
  ORBIT_ELECTRON: "1",
  ORBIT_ELECTRON_DEV_URL: DEV_URL,
};

const compile = spawn(process.execPath, ["scripts/build-electron.mjs"], {
  cwd: root,
  env,
  stdio: "inherit",
});
const compileExit = await new Promise((resolve) => compile.on("exit", resolve));
if (compileExit !== 0) {
  console.error("Electron main/preload build failed");
  process.exit(compileExit ?? 1);
}

const vite = run("pnpm", ["dev", "--host", DEV_HOST, "--port", String(DEV_PORT)], env);
vite.on("exit", (code) => {
  if (code !== 0) process.exitCode = code ?? 1;
});

await waitForServer(DEV_URL).catch((error) => {
  console.error(error.message);
  stopChildren();
  process.exit(1);
});

const { default: electronPath } = await import("electron");
const electron = run(electronPath, ["."], env);
electron.on("exit", (code) => {
  stopChildren();
  process.exit(code ?? 0);
});
