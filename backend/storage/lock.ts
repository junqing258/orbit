import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { errorMessage, pathExistsSync } from "../util";

export interface DataDirLock {
  release(): void;
}

function helperCandidatePaths(): string[] {
  const candidates: string[] = [];
  if (process.env.ORBIT_LOCK_HELPER) candidates.push(process.env.ORBIT_LOCK_HELPER);
  const dir = process.env.ORBIT_NATIVE_HELPER_DIR;
  if (dir) candidates.push(path.join(dir, "orbit-lock-helper"));
  candidates.push(
    path.resolve(__dirname, "..", "..", "native", "macos", "bin", "orbit-lock-helper"),
  );
  candidates.push(
    path.resolve(__dirname, "..", "native", "macos", "bin", "orbit-lock-helper"),
  );
  return candidates;
}

function lockHelperPath(): string | null {
  if (process.platform !== "darwin") return null;
  return helperCandidatePaths().find((candidate) => pathExistsSync(candidate)) ?? null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** IPC with only the required bytes ever leaving this process. */
async function acquireViaHelper(lockPath: string): Promise<DataDirLock> {
  const helper = lockHelperPath();
  if (!helper) throw new Error("lock helper unavailable");
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [lockPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      detached: false,
    });
    let stdout = "";
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("data lock helper timed out")), 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("locked\n")) {
        settled = true;
        clearTimeout(timer);
        resolve(lockFromChild(child));
      } else if (stdout.includes("busy\n")) {
        fail(
          new Error(
            `数据目录 ${path.dirname(lockPath)} 已被另一个 Orbit 后端使用，请先退出已有实例`,
          ),
        );
      }
    });
    child.on("error", (error) => fail(error));
    child.on("exit", (code) => {
      if (!settled) fail(new Error(`data lock helper exited (${code})`));
    });
  });
}

function lockFromChild(child: ChildProcess): DataDirLock {
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 500).unref();
    },
  };
}

/**
 * Fallback advisory lock used only when the Swift helper is unavailable.
 * It has the same crash-release semantics (PID liveness check) but cannot
 * mutually exclude a Rust `flock()` holder, so release builds must bundle the
 * helper.
 */
function acquireViaPidFile(dataDir: string): DataDirLock {
  const lockPath = path.join(dataDir, "orbit.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o644 });
      return {
        release() {
          try {
            const owner = fs.readFileSync(lockPath, "utf8").trim();
            if (owner === String(process.pid)) fs.unlinkSync(lockPath);
          } catch {
            // Already removed or unreadable.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let owner = 0;
      try {
        owner = Number(fs.readFileSync(lockPath, "utf8").trim());
      } catch {
        // Ignore unreadable lock files.
      }
      if (owner > 0 && !processAlive(owner)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another process may have raced us.
        }
        continue;
      }
      throw new Error(
        `数据目录 ${dataDir} 已被另一个 Orbit 后端使用，请先退出已有实例`,
      );
    }
  }
  throw new Error(`无法锁定数据目录 ${dataDir}`);
}

export async function acquireDataDirLock(dataDir: string): Promise<DataDirLock> {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, "orbit.lock");
  if (lockHelperPath()) {
    try {
      return await acquireViaHelper(lockPath);
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  }
  return acquireViaPidFile(dataDir);
}
