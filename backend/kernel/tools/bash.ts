/** Shell execution with process-group isolation, streaming output and macOS seatbelt sandbox. */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CancelledError } from "../errors";
import type { KernelCapabilities } from "../types";
import { filterEnvironment } from "./shellenv";
import type {
  CommandAnalysis,
  RequestedPermissions,
  SandboxMode,
} from "./approval-gate";

export const DEFAULT_BASH_TIMEOUT_S = 120;
export const MAX_BASH_TIMEOUT_S = 600;
export const TOOL_OUTPUT_MAX_CHARS = 40_000;
export const UI_OUTPUT_MAX_CHARS = 20_000;

export interface BashRunOptions {
  command: string;
  description: string;
  timeoutS?: number;
  cwd: string;
  sandboxMode: SandboxMode;
  writableRoots: string[];
  deniedWriteRoots: string[];
  networkAccess: boolean;
  envOverrides: Record<string, string>;
  shellEnvironmentPolicy: unknown;
  turn: number;
  callIndex: number;
  outputDir: string;
  toolOutputMaxChars: number;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
  escalatedPermissions?: RequestedPermissions;
  analysis?: CommandAnalysis;
  /** Injectable for tests; defaults to /usr/bin/sandbox-exec. */
  sandboxExecPath?: string | null;
  /** Directory used to record live child process ownership for crash recovery. */
  processRecordDir?: string | null;
}

export interface BashResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  outputPath: string;
  binary: boolean;
}

export function checkMacSandbox(sandboxExecPath = "/usr/bin/sandbox-exec"): {
  available: boolean;
  reason: string | null;
} {
  if (process.platform !== "darwin") {
    return {
      available: false,
      reason: "OS 级沙箱首期仅支持 macOS；当前平台请继续使用 Codex 引擎",
    };
  }
  if (!fs.existsSync(sandboxExecPath)) {
    return { available: false, reason: `未找到 sandbox-exec（${sandboxExecPath}）` };
  }
  return { available: true, reason: null };
}

export function kernelCapabilities(): KernelCapabilities {
  const sandbox = checkMacSandbox();
  const supported = process.platform === "darwin" && sandbox.available;
  return {
    engine: "orbit",
    supported,
    platform: process.platform,
    reason: supported
      ? null
      : sandbox.reason ?? "当前平台暂不支持独立内核的沙箱执行",
    sandbox: {
      osIsolation: supported,
      networkIsolation: supported,
      detail: supported
        ? "macOS seatbelt (sandbox-exec)"
        : "不可用：受限模式会被拒绝，绝不静默退化为全权限",
    },
    bash: supported,
    toolEngine: supported,
  };
}

function quoteSeatbelt(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
}

export function buildSandboxProfile(options: {
  mode: SandboxMode;
  writableRoots: string[];
  deniedWriteRoots?: string[];
  networkAccess: boolean;
}): string {
  if (options.mode === "danger-full-access") {
    return "(version 1)\n(allow default)\n";
  }
  const lines: string[] = ["(version 1)", "(allow default)"];
  if (options.mode === "read-only") {
    lines.push("(deny file-write*)");
    lines.push('(allow file-write* (literal "/dev/null"))');
  } else {
    lines.push("(deny file-write*)");
    lines.push('(allow file-write* (literal "/dev/null") (subpath "/tmp") (subpath "/private/tmp"))');
    for (const root of options.writableRoots) {
      if (!root) continue;
      const resolved = path.resolve(root);
      const real = (() => {
        try {
          return fs.realpathSync(resolved);
        } catch {
          return resolved;
        }
      })();
      lines.push(`(allow file-write* (subpath "${quoteSeatbelt(resolved)}"))`);
      if (real !== resolved) {
        lines.push(`(allow file-write* (subpath "${quoteSeatbelt(real)}"))`);
      }
    }
  }
  for (const denied of options.deniedWriteRoots ?? []) {
    if (!denied) continue;
    const resolved = path.resolve(denied);
    lines.push(`(deny file-write* (subpath "${quoteSeatbelt(resolved)}"))`);
  }
  // Writable roots that live inside a denied root (e.g. bot workspace inside the
  // Orbit data directory) are re-allowed after the deny rule.
  for (const root of options.writableRoots) {
    if (!root) continue;
    const resolved = path.resolve(root);
    for (const denied of options.deniedWriteRoots ?? []) {
      if (!denied) continue;
      const deniedResolved = path.resolve(denied);
      if (resolved !== deniedResolved && resolved.startsWith(`${deniedResolved}${path.sep}`)) {
        lines.push(`(allow file-write* (subpath "${quoteSeatbelt(resolved)}"))`);
        try {
          const real = fs.realpathSync(resolved);
          if (real !== resolved) {
            lines.push(`(allow file-write* (subpath "${quoteSeatbelt(real)}"))`);
          }
        } catch {
          // Path may not exist yet.
        }
      }
    }
  }
  if (!options.networkAccess) {
    lines.push("(deny network*)");
  }
  return `${lines.join("\n")}\n`;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export function readBoundedOutput(outputPath: string, maxBytes = 4_000_000): Buffer {
  const stat = fs.statSync(outputPath);
  if (stat.size <= maxBytes) return fs.readFileSync(outputPath);
  const half = Math.floor(maxBytes / 2);
  const fd = fs.openSync(outputPath, "r");
  try {
    const head = Buffer.alloc(half);
    const tail = Buffer.alloc(half);
    fs.readSync(fd, head, 0, half, 0);
    fs.readSync(fd, tail, 0, half, Math.max(0, stat.size - half));
    return Buffer.concat([
      head,
      Buffer.from(
        `\n…[${stat.size - 2 * half} bytes omitted here; full output: ${outputPath}]…\n`,
        "utf8",
      ),
      tail,
    ]);
  } finally {
    fs.closeSync(fd);
  }
}

export function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  if (sample.includes(0)) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return sample.length > 0 && control / sample.length > 0.3;
}

export function truncateMiddle(text: string, limit: number, fullPath: string | null): string {
  if (limit <= 0 || text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  const removed = text.length - head - tail;
  const where = fullPath ? `; full output: ${fullPath}` : "";
  return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(-tail)}`;
}

function processStartTime(pid: number): string | null {
  try {
    const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
    });
    if (result.status !== 0) return null;
    const value = result.stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeProcessRecord(
  directory: string | null | undefined,
  childPid: number | undefined,
  command: string,
  cwd: string,
): string | null {
  if (!directory || !childPid) return null;
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `${childPid}.json`);
    const payload = {
      pid: childPid,
      psStart: processStartTime(childPid),
      command,
      cwd,
      recordedAt: Date.now(),
    };
    fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function removeProcessRecord(file: string | null): void {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Best effort.
  }
}

export async function runBash(options: BashRunOptions): Promise<BashResult> {
  const { command, cwd, signal, turn, callIndex, outputDir } = options;
  const rawTimeout = options.timeoutS ?? DEFAULT_BASH_TIMEOUT_S;
  const timeout = Number(rawTimeout);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > MAX_BASH_TIMEOUT_S) {
    throw new Error(
      `bash: timeout_s must be between 1 and ${MAX_BASH_TIMEOUT_S} seconds, got ${String(options.timeoutS)}; the command was not run`,
    );
  }
  if (!cwd || cwd.includes("\x00")) {
    throw new Error("bash: invalid working directory");
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new Error(`bash: working directory does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`bash: working directory is not a directory: ${cwd}`);
  }

  const sandboxOk = options.sandboxMode === "danger-full-access" ? true : checkMacSandbox(options.sandboxExecPath ?? undefined).available;
  if (!sandboxOk) {
    throw new Error(
      `[orbit] 受限沙箱不可用，已拒绝执行（不会静默退化为全权限）: ${
        checkMacSandbox(options.sandboxExecPath ?? undefined).reason ?? "unknown"
      }`,
    );
  }

  const escalated = options.escalatedPermissions ?? {};
  const writableRoots = [
    ...options.writableRoots,
    ...(escalated.writeRoots ?? []),
  ];
  let sandboxMode: SandboxMode = options.sandboxMode;
  if (sandboxMode === "read-only" && escalated.workspaceWrite) {
    sandboxMode = "workspace-write";
  }
  const networkAccess =
    options.networkAccess || Boolean(escalated.network);

  // Build environment: merge trusted overrides, then filter secrets.
  const mergedEnv = { ...process.env, ...options.envOverrides };
  const filteredEnv = filterEnvironment(
    mergedEnv,
    options.shellEnvironmentPolicy as never,
  );
  const env = { ...filteredEnv };

  let argv: string[];
  const bashPath = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  if (sandboxMode === "danger-full-access") {
    argv = [bashPath, "-lc", command];
  } else {
    const profile = buildSandboxProfile({
      mode: sandboxMode,
      writableRoots,
      deniedWriteRoots: options.deniedWriteRoots,
      networkAccess,
    });
    const sandboxExec = options.sandboxExecPath ?? "/usr/bin/sandbox-exec";
    argv = [sandboxExec, "-p", profile, bashPath, "-lc", command];
  }

  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const outputPath = path.join(outputDir, `t${String(turn).padStart(3, "0")}_c${callIndex}.txt`);
  const fd = fs.openSync(outputPath, "w", 0o600);
  try {
    fs.writeSync(fd, Buffer.from(`$ ${command}\n`, "utf8"));
  } catch {
    // Ignore header write failures; command output will still stream.
  }

  const started = Date.now();
  let timedOut = false;
  let cancelled = false;
  let exitCode: number | null = null;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let displayChars = 0;
  let streamedAny = false;

  return await new Promise<BashResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      fs.closeSync(fd);
      reject(error);
      return;
    }
    const processRecord = writeProcessRecord(
      options.processRecordDir,
      child.pid,
      command,
      cwd,
    );
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      removeProcessRecord(processRecord);
    };
    const finish = (result: BashResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
      resolve(result);
    };
    const abort = (reason: "timeout" | "cancel") => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      else cancelled = true;
      killGroup(child.pid);
      // Escalate in case the shell ignored SIGKILL (rare).
      killTimer = setTimeout(() => {
        killGroup(child.pid);
      }, 200);
      killTimer.unref?.();
    };
    const onAbort = () => abort("cancel");
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const handleChunk = (chunk: Buffer) => {
      try {
        fs.writeSync(fd, chunk);
      } catch {
        // Disk failure: keep streaming output to callback.
      }
      const text = decoder.decode(chunk, { stream: true });
      if (!text) return;
      if (!looksBinary(chunk)) {
        if (displayChars < UI_OUTPUT_MAX_CHARS) {
          const remaining = UI_OUTPUT_MAX_CHARS - displayChars;
          const piece = text.slice(0, remaining);
          if (piece) {
            displayChars += piece.length;
            options.onOutput?.(piece);
          }
        }
      } else if (!streamedAny) {
        streamedAny = true;
        options.onOutput?.(`[binary output]\n`);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => handleChunk(chunk));
    child.stderr?.on("data", (chunk: Buffer) => handleChunk(chunk));

    timeoutTimer = setTimeout(() => abort("timeout"), timeout * 1000);
    timeoutTimer.unref?.();

    child.on("error", (error) => {
      fs.closeSync(fd);
      cleanup();
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (code) => {
      exitCode = code;
      const tail = decoder.decode();
      if (tail) {
        try {
          fs.writeSync(fd, Buffer.from(tail, "utf8"));
        } catch {
          // Ignore.
        }
        if (!looksBinary(Buffer.from(tail)) && displayChars < UI_OUTPUT_MAX_CHARS) {
          const piece = tail.slice(0, UI_OUTPUT_MAX_CHARS - displayChars);
          if (piece) {
            displayChars += piece.length;
            options.onOutput?.(piece);
          }
        }
      }
      if (cancelled) {
        finish({
          output: "",
          exitCode,
          timedOut: false,
          cancelled: true,
          durationMs: Date.now() - started,
          outputPath,
          binary: false,
        });
        return;
      }
      let raw: Buffer;
      try {
        raw = readBoundedOutput(outputPath);
      } catch {
        raw = Buffer.alloc(0);
      }
      const prefix = Buffer.from(`$ ${command}\n`, "utf8");
      if (raw.length >= prefix.length && raw.subarray(0, prefix.length).equals(prefix)) {
        raw = raw.subarray(prefix.length);
      }
      const binary = looksBinary(raw);
      let text: string;
      if (binary) {
        const statSize = (() => {
          try {
            return fs.statSync(outputPath).size;
          } catch {
            return raw.length;
          }
        })();
        text = `[binary output: ${statSize} bytes; full output: ${outputPath}]`;
      } else {
        text = raw.toString("utf8");
      }
      const shown = truncateMiddle(
        text,
        options.toolOutputMaxChars || TOOL_OUTPUT_MAX_CHARS,
        outputPath,
      );
      const tailLine = timedOut
        ? `[killed after ${timeout}s timeout]`
        : `[exit ${code ?? "null"}, ${((Date.now() - started) / 1000).toFixed(1)}s]`;
      finish({
        output: `${shown.trim().length > 0 ? `${shown.replace(/\n+$/u, "")}\n` : ""}${tailLine}`,
        exitCode,
        timedOut,
        cancelled: false,
        durationMs: Date.now() - started,
        outputPath,
        binary,
      });
    });
  }).then((result) => {
    if (result.cancelled || cancelled) throw new CancelledError();
    return result;
  });
}
