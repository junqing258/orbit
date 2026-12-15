/**
 * Approval gate for the built-in kernel.
 *
 * The sandbox is the actual security boundary; the command classifier here only
 * decides when to ask the user before escalating permissions. Approvals are
 * session-scoped on `accept_for_session`, grant only the explicit capabilities
 * that were requested, and are never inherited by forks or migrations (those get
 * new session ids).
 */
import path from "node:path";

import type { ApprovalDecisionKind } from "../../types";
import { CancelledError } from "../errors";

export type ApprovalPolicy = "never" | "on-request" | "untrusted";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface RequestedPermissions {
  network?: boolean;
  workspaceWrite?: boolean;
  writeRoots?: string[];
  commandExecution?: boolean;
}

export interface CapabilityGrant {
  network: boolean;
  workspaceWrite: boolean;
  writeRoots: string[];
  commandExecution: boolean;
}

export interface CommandAnalysis {
  readOnly: boolean;
  writes: boolean;
  network: boolean;
  writeRoots: string[];
  dangerous: boolean;
}

export interface ApprovalRequest {
  sessionId: string;
  runtimeId: string;
  taskId: string;
  command: string;
  cwd: string;
  reason: string;
  requestedPermissions: RequestedPermissions;
  summary: string;
}

export interface ApprovalDecisionResult {
  decision: ApprovalDecisionKind;
}

export type EmitApproval = (request: {
  approvalId: string;
  runtimeId: string;
  sessionId: string;
  taskId: string;
  kind: "commandExecution";
  summary: string;
  detail: Record<string, unknown>;
}) => void;

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "less",
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  "date",
  "whoami",
  "id",
  "uname",
  "which",
  "type",
  "stat",
  "file",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "du",
  "df",
  "rg",
  "grep",
  "fd",
  "tree",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "test",
  "basename",
  "printenv",
  "find",
  "sed",
]);

const NETWORK_COMMANDS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "telnet",
  "ftp",
  "dig",
  "nslookup",
  "ping",
  "gh",
]);

const WRITE_COMMANDS = new Set([
  "cp",
  "mv",
  "rm",
  "rmdir",
  "touch",
  "mkdir",
  "chmod",
  "chown",
  "ln",
  "dd",
  "truncate",
  "tee",
  "patch",
  "install",
  "rsync",
]);

const SHELL_SEPARATORS = /(?:&&|\|\||;|\||\n|\(|\)|\{|\})/u;

function splitSegments(command: string): string[] {
  return command
    .split(SHELL_SEPARATORS)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === ">" || ch === "<" || ch === "`" || ch === "$") {
      // Keep shell metacharacters as separate tokens for detection.
      if (current) {
        tokens.push(current);
        current = "";
      }
      tokens.push(ch);
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolvePathToken(token: string, cwd: string): string | null {
  if (!token) return null;
  if (token.startsWith("~")) {
    return path.resolve(process.env.HOME ?? "/", token.slice(1).replace(/^\//u, ""));
  }
  if (path.isAbsolute(token)) return path.resolve(token);
  if (token.startsWith(".") || token.includes("/")) return path.resolve(cwd, token);
  return null;
}

const BASE_ENV_PROBE = /(?:^|\s)(?:env|export|printenv)\b/u;

/** Best-effort classification. Never a security boundary: the OS sandbox enforces access. */
export function analyzeCommand(
  command: string,
  cwd: string,
  writableRoots: string[],
): CommandAnalysis {
  const segments = splitSegments(command);
  let readOnly = true;
  let writes = false;
  let network = false;
  let dangerous = false;
  const writeRoots = new Set<string>();
  for (const segment of segments) {
    const tokens = tokenize(segment);
    if (tokens.length === 0) continue;
    // Inline environment assignments (FOO=bar cmd).
    let index = 0;
    while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index])) index += 1;
    const cmd = tokens[index] ?? "";
    const args = tokens.slice(index + 1);
    const lowerCmd = path.basename(cmd).toLowerCase();
    // Redirection detection.
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === ">") {
        const target = tokens[i + 1];
        if (target && target !== "/dev/null" && !target.startsWith("&")) {
          writes = true;
          readOnly = false;
          const resolved = resolvePathToken(target, cwd);
          if (resolved && !writableRoots.some((root) => isInside(root, resolved))) {
            writeRoots.add(path.dirname(resolved));
          }
        }
      }
      if (tokens[i] === "<") {
        // Input redirection is read-only.
      }
      if (tokens[i] === "`" || tokens[i] === "$") {
        readOnly = false;
      }
    }
    if (SHELL_SEPARATORS.test(segment) || /\$\(/u.test(segment) || /`/u.test(segment)) {
      readOnly = false;
      writes = true;
    }
    if (BASE_ENV_PROBE.test(segment)) {
      readOnly = readOnly && ["env", "printenv"].includes(lowerCmd);
    }
    if (NETWORK_COMMANDS.has(lowerCmd)) {
      network = true;
      readOnly = false;
    }
    if (lowerCmd === "sed" && args.some((arg) => arg === "-i" || arg.startsWith("-i"))) {
      writes = true;
      readOnly = false;
    }
    if (lowerCmd === "git") {
      const sub = args.find((arg) => !arg.startsWith("-")) ?? "";
      if (["status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "remote", "describe", "blame", "grep"].includes(sub)) {
        // Read-only git subcommands unless branch deletes etc.
        if (sub === "branch" && args.some((a) => ["-d", "-D", "-m", "-M"].includes(a))) {
          writes = true;
          readOnly = false;
        }
      } else if (["clone", "fetch", "pull", "push", "submodule"].includes(sub)) {
        network = true;
        writes = true;
        readOnly = false;
      } else {
        writes = true;
        readOnly = false;
      }
    }
    if (WRITE_COMMANDS.has(lowerCmd)) {
      writes = true;
      readOnly = false;
      if (lowerCmd === "rsync" || args.some((arg) => arg.startsWith("--delete"))) dangerous = true;
      const nonFlags = args.filter((arg) => !arg.startsWith("-"));
      if (lowerCmd === "mv" || lowerCmd === "cp" || lowerCmd === "touch" || lowerCmd === "mkdir" || lowerCmd === "ln" || lowerCmd === "install") {
        const dest = nonFlags[nonFlags.length - 1];
        const resolved = dest ? resolvePathToken(dest, cwd) : null;
        if (resolved && !writableRoots.some((root) => isInside(root, resolved))) {
          writeRoots.add(path.dirname(resolved));
        }
      }
      for (const arg of nonFlags) {
        const resolved = resolvePathToken(arg, cwd);
        if (resolved && !writableRoots.some((root) => isInside(root, resolved))) {
          writeRoots.add(path.dirname(resolved));
        }
      }
    }
    if (lowerCmd === "find" && args.some((arg) => ["-delete", "-exec", "-execdir", "-ok"].includes(arg))) {
      writes = true;
      readOnly = false;
    }
    if (lowerCmd === "xargs" || lowerCmd === "eval" || lowerCmd === "sh" || lowerCmd === "bash" || lowerCmd === "zsh") {
      readOnly = false;
      writes = true;
    }
    if (["npm", "pnpm", "yarn", "bun"].includes(lowerCmd)) {
      const sub = args[0] ?? "";
      if (["install", "add", "update", "upgrade", "publish", "create", "dlx"].includes(sub)) {
        network = true;
      }
      writes = true;
      readOnly = false;
    }
    if (["pip", "pip3", "uv", "poetry"].includes(lowerCmd)) {
      writes = true;
      readOnly = false;
      if (["install", "add", "sync", "download"].includes(args[0] ?? "")) network = true;
    }
    if (["apt", "apt-get", "brew", "nix", "port"].includes(lowerCmd)) {
      writes = true;
      readOnly = false;
      if (["install", "update", "upgrade", "add"].includes(args[0] ?? "")) network = true;
    }
    if (lowerCmd === "sudo" || lowerCmd === "su" || lowerCmd === "doas") {
      dangerous = true;
      readOnly = false;
      writes = true;
    }
    if (lowerCmd === "kill" || lowerCmd === "pkill" || lowerCmd === "killall") {
      dangerous = true;
      readOnly = false;
    }
    if (
      !READ_ONLY_COMMANDS.has(lowerCmd) &&
      !NETWORK_COMMANDS.has(lowerCmd) &&
      !WRITE_COMMANDS.has(lowerCmd) &&
      lowerCmd !== "git"
    ) {
      // Scripting environments and unknown commands are conservatively treated
      // as not read-only (the sandbox remains the actual security boundary).
      readOnly = false;
    }
  }
  return {
    readOnly,
    writes,
    network,
    writeRoots: [...writeRoots],
    dangerous,
  };
}

export class ApprovalGate {
  private readonly pending = new Map<
    string,
    {
      resolve: (decision: ApprovalDecisionKind) => void;
      reject: (error: Error) => void;
      cleanup: () => void;
    }
  >();
  private readonly grants = new Map<string, CapabilityGrant>();
  private counter = 0;

  constructor(private readonly emit: EmitApproval) {}

  clearSessionGrants(sessionId: string): void {
    this.grants.delete(sessionId);
  }

  clear(): void {
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(new CancelledError());
    }
    this.pending.clear();
  }

  /** Resolve a pending approval. Late/unknown approvals are safely ignored. */
  respond(approvalId: string, decision: ApprovalDecisionKind): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) return false;
    this.pending.delete(approvalId);
    entry.cleanup();
    if (decision === "accept_for_session") {
      const grant = this.pendingGrants.get(approvalId);
      if (grant) {
        this.pendingGrants.delete(approvalId);
        this.mergeGrant(grant.sessionId, grant.permissions);
      }
    } else {
      this.pendingGrants.delete(approvalId);
    }
    entry.resolve(decision);
    return true;
  }

  private readonly pendingGrants = new Map<
    string,
    { sessionId: string; permissions: RequestedPermissions }
  >();

  private mergeGrant(sessionId: string, permissions: RequestedPermissions): void {
    const existing = this.grants.get(sessionId) ?? {
      network: false,
      workspaceWrite: false,
      writeRoots: [],
      commandExecution: false,
    };
    const next: CapabilityGrant = {
      network: existing.network || Boolean(permissions.network),
      workspaceWrite: existing.workspaceWrite || Boolean(permissions.workspaceWrite),
      writeRoots: [...new Set([...existing.writeRoots, ...(permissions.writeRoots ?? [])])],
      commandExecution: existing.commandExecution || Boolean(permissions.commandExecution),
    };
    this.grants.set(sessionId, next);
  }

  private isGranted(sessionId: string, requested: RequestedPermissions): boolean {
    const grant = this.grants.get(sessionId);
    if (!grant) return false;
    if (requested.network && !grant.network) return false;
    if (requested.workspaceWrite && !grant.workspaceWrite) return false;
    if (requested.commandExecution && !grant.commandExecution) return false;
    for (const root of requested.writeRoots ?? []) {
      if (!grant.writeRoots.includes(root)) return false;
    }
    return true;
  }

  /**
   * Decide whether a shell command needs approval and wait for the decision.
   * Returns the granted permissions for the execution (possibly escalated).
   */
  async authorizeBash(input: {
    sessionId: string;
    runtimeId: string;
    taskId: string;
    command: string;
    cwd: string;
    approvalPolicy: ApprovalPolicy;
    sandboxMode: SandboxMode;
    writableRoots: string[];
    networkAccess: boolean;
    signal?: AbortSignal;
  }): Promise<{ decision: ApprovalDecisionKind | "auto"; permissions: RequestedPermissions; analysis: CommandAnalysis }> {
    const { sessionId, runtimeId, taskId, command, cwd, approvalPolicy, sandboxMode, writableRoots } = input;
    const analysis = analyzeCommand(command, cwd, writableRoots);
    const requested: RequestedPermissions = {};
    const reasons: string[] = [];

    if (approvalPolicy === "untrusted" && !analysis.readOnly) {
      requested.commandExecution = true;
      reasons.push("untrusted policy requires approval for non-read-only commands");
    }
    if (sandboxMode === "read-only" && analysis.writes) {
      requested.workspaceWrite = true;
      reasons.push("read-only sandbox needs write escalation");
    }
    if (sandboxMode === "workspace-write" && analysis.writeRoots.length > 0) {
      requested.writeRoots = analysis.writeRoots;
      reasons.push("writes outside workspace require escalation");
    }
    if (sandboxMode === "danger-full-access") {
      if (analysis.network && !input.networkAccess) {
        requested.network = true;
        reasons.push("network access is disabled by default");
      }
      if (analysis.writeRoots.length > 0) {
        requested.writeRoots = [
          ...new Set([...(requested.writeRoots ?? []), ...analysis.writeRoots]),
        ];
        reasons.push("writes outside workspace require approval");
      }
    }
    if (!input.networkAccess && analysis.network) {
      requested.network = true;
      reasons.push("network access is disabled by default");
    }
    if (approvalPolicy === "on-request" && sandboxMode === "workspace-write" && analysis.dangerous) {
      requested.commandExecution = true;
      reasons.push("potentially destructive command");
    }

    if (approvalPolicy === "never") {
      return { decision: "auto", permissions: {}, analysis };
    }
    if (Object.keys(requested).length === 0 || this.isGranted(sessionId, requested)) {
      return { decision: "auto", permissions: requested, analysis };
    }
    const reason =
      reasons.join("; ") ||
      (approvalPolicy === "untrusted"
        ? "untrusted policy requires approval for this command"
        : "command requests elevated permissions");
    const summary = `执行命令：${command.length > 160 ? `${command.slice(0, 157)}...` : command}`;
    const approvalId = `appr-${Date.now()}-${++this.counter}`;
    const detail = {
      command,
      cwd,
      reason,
      requestedPermissions: requested,
    };
    this.emit({
      approvalId,
      runtimeId,
      sessionId,
      taskId,
      kind: "commandExecution",
      summary,
      detail,
    });
    const decision = await new Promise<ApprovalDecisionKind>((resolve, reject) => {
      if (input.signal?.aborted) {
        reject(new CancelledError());
        return;
      }
      const onAbort = () => {
        const entry = this.pending.get(approvalId);
        if (entry) {
          this.pending.delete(approvalId);
          this.pendingGrants.delete(approvalId);
          entry.cleanup();
          reject(new CancelledError());
        }
      };
      const cleanup = () => input.signal?.removeEventListener("abort", onAbort);
      this.pending.set(approvalId, { resolve, reject, cleanup });
      this.pendingGrants.set(approvalId, { sessionId, permissions: requested });
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (decision === "decline") {
      return { decision: "decline", permissions: {}, analysis };
    }
    return {
      decision,
      permissions: decision === "accept_for_session" ? requested : requested,
      analysis,
    };
  }
}
