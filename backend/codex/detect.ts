import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { AgentType, CodexBinaryInfo } from "../types";
import { errorMessage, isFileSync } from "../util";

function candidateInstalled(target: string): boolean {
  return isFileSync(target);
}

function findInPath(): string | null {
  const pathValue = process.env.PATH ?? "";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, "codex");
    if (candidateInstalled(candidate)) return candidate;
  }
  return null;
}

function findCodexInNvm(nvmDir: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(path.join(nvmDir, "versions", "node"));
  } catch {
    return null;
  }
  const versions = entries
    .map((name) => {
      if (!name.startsWith("v")) return null;
      const raw = name.slice(1).split(".");
      if (raw.length !== 3 || raw.some((part) => !/^\d+$/.test(part))) return null;
      return {
        version: raw.map(Number),
        path: path.join(nvmDir, "versions", "node", name, "bin", "codex"),
      };
    })
    .filter((entry): entry is { version: number[]; path: string } => entry !== null);
  versions.sort((a, b) => {
    for (let index = 0; index < 3; index += 1) {
      if (a.version[index] !== b.version[index]) {
        return b.version[index] - a.version[index];
      }
    }
    return 0;
  });
  for (const entry of versions) {
    if (candidateInstalled(entry.path)) return entry.path;
  }
  return null;
}

function findCodexInSystem(): string | null {
  const fromPath = findInPath();
  if (fromPath) return fromPath;
  const candidates = ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"];
  const home = process.env.HOME;
  if (home) {
    candidates.push(
      path.join(home, ".local", "bin", "codex"),
      path.join(home, ".npm-global", "bin", "codex"),
      path.join(home, ".volta", "bin", "codex"),
    );
  }
  const found = candidates.find((candidate) => candidateInstalled(candidate));
  if (found) return found;
  const nvmDir =
    (process.env.NVM_DIR && process.env.NVM_DIR.trim().length > 0
      ? process.env.NVM_DIR
      : null) ?? (home ? path.join(home, ".nvm") : null);
  return nvmDir ? findCodexInNvm(nvmDir) : null;
}

/** npm's Codex launcher uses /usr/bin/env node, so keep its sibling Node.js
 * available without changing the global PATH. */
export function codexPathEnvironment(executable: string): string {
  const binDir = path.dirname(executable);
  if (!binDir || binDir === ".") return process.env.PATH ?? "";
  const current = process.env.PATH;
  return current ? `${binDir}${path.delimiter}${current}` : binDir;
}

function runCommand(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export async function detectCodexBinary(
  customPath: string | null | undefined,
): Promise<CodexBinaryInfo> {
  let candidate: string | null;
  const custom = customPath?.trim();
  if (custom && custom.length > 0) {
    if (isFileSync(custom) && fs.statSync(custom).isFile()) {
      candidate = custom;
    } else {
      return {
        found: false,
        path: custom,
        version: null,
        message: `自定义 Codex 路径不存在: ${custom}`,
      };
    }
  } else {
    candidate = findCodexInSystem();
  }
  if (!candidate) {
    return {
      found: false,
      path: null,
      version: null,
      message: "未在系统 PATH 或常见安装路径中检测到 codex 可执行文件",
    };
  }
  const env = {
    ...process.env,
    PATH: codexPathEnvironment(candidate),
  };
  try {
    const outcome = await runCommand(candidate, ["--version"], env);
    if (outcome.code === 0) {
      const lines = outcome.stdout.split("\n");
      const version =
        [...lines].reverse().find((line) => line.trim().length > 0)?.trim() ?? null;
      return {
        found: true,
        path: candidate,
        version,
        message: "已检测到可用 Codex CLI",
      };
    }
    return {
      found: false,
      path: candidate,
      version: null,
      message: `codex --version 执行失败: ${outcome.stderr.trim()}`,
    };
  } catch (error) {
    return {
      found: false,
      path: candidate,
      version: null,
      message: `无法执行 codex: ${errorMessage(error)}`,
    };
  }
}

export function agentTypeOfCodex(): AgentType {
  return "codex";
}
