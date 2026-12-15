import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildSandboxProfile,
  checkMacSandbox,
  runBash,
  looksBinary,
  truncateMiddle,
  UI_OUTPUT_MAX_CHARS,
} from "./tools/bash";
import {
  ApprovalGate,
  analyzeCommand,
  type RequestedPermissions,
} from "./tools/approval-gate";
import { filterEnvironment } from "./tools/shellenv";
import { ToolRegistry } from "./tools/registry";

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function bashOptions(root: string, overrides: Partial<Parameters<typeof runBash>[0]> = {}) {
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  return {
    command: "echo ok",
    description: "test command",
    cwd: workspace,
    sandboxMode: "workspace-write" as const,
    writableRoots: [workspace],
    deniedWriteRoots: [],
    networkAccess: false,
    envOverrides: {},
    shellEnvironmentPolicy: { inherit: "all", ignore_default_excludes: false },
    turn: 1,
    callIndex: 1,
    outputDir: path.join(root, "outputs"),
    toolOutputMaxChars: 40_000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe.skipIf(process.platform !== "darwin")("bash sandbox", () => {
  it("reports macOS sandbox availability", () => {
    expect(checkMacSandbox().available).toBe(true);
  });

  it("allows workspace writes and denies outside writes in workspace-write mode", async () => {
    const root = tempDir("orbit-sandbox-");
    const outside = path.join(root, "outside.txt");
    const options = bashOptions(root);
    const insideResult = await runBash({
      ...options,
      command: "echo inside > inside.txt && cat inside.txt",
    });
    expect(insideResult.exitCode).toBe(0);
    expect(insideResult.output).toContain("inside");
    const outsideResult = await runBash({
      ...options,
      command: `echo escape > "${outside}"`,
    });
    expect(outsideResult.exitCode).not.toBe(0);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("denies writes in read-only mode", async () => {
    const root = tempDir("orbit-sandbox-ro-");
    const options = bashOptions(root, { sandboxMode: "read-only" });
    const result = await runBash({
      ...options,
      command: "echo x > nope.txt",
    });
    expect(result.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(options.cwd, "nope.txt"))).toBe(false);
  });

  it("denies symlink escape and network access", async () => {
    const root = tempDir("orbit-sandbox-link-");
    const options = bashOptions(root);
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(options.cwd, "link"));
    const linkResult = await runBash({
      ...options,
      command: "echo escaped > link/file.txt",
    });
    expect(linkResult.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(outsideDir, "file.txt"))).toBe(false);
    const netResult = await runBash({
      ...options,
      command:
        "node -e 'const net=require(\"net\");const s=net.connect(9,\"127.0.0.1\");s.on(\"connect\",()=>{console.log(\"CONNECTED\");process.exit(0)});s.on(\"error\",e=>{console.log(\"NET_DENIED\");process.exit(3)});setTimeout(()=>process.exit(4),2000)'",
    });
    expect(netResult.output).not.toContain("CONNECTED");
    expect(netResult.exitCode).not.toBe(0);
  });

  it("denies writes to the data directory even if it contains the workspace", async () => {
    const root = tempDir("orbit-sandbox-data-");
    const dataDir = path.join(root, "data");
    const workspace = path.join(dataDir, "bot-workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const options = bashOptions(root, {
      cwd: workspace,
      writableRoots: [workspace],
      deniedWriteRoots: [dataDir],
    });
    const allowed = await runBash({
      ...options,
      command: "echo ok > artifact.txt",
    });
    expect(allowed.exitCode).toBe(0);
    const denied = await runBash({
      ...options,
      command: "mkdir -p ../sessions && echo hacked > ../sessions/transcript.json",
    });
    expect(denied.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(dataDir, "sessions"))).toBe(false);
    expect(buildSandboxProfile({ mode: "read-only", writableRoots: [], networkAccess: false })).toContain("(deny network*)");
  });

  it("keeps full output on disk, truncates UI stream and model result, and detects binary", async () => {
    const root = tempDir("orbit-sandbox-output-");
    const chunks: string[] = [];
    const options = bashOptions(root, { onOutput: (chunk) => chunks.push(chunk) });
    const result = await runBash({
      ...options,
      command: "yes line | head -n 20000",
    });
    expect(result.exitCode).toBe(0);
    expect(chunks.join("").length).toBeLessThanOrEqual(UI_OUTPUT_MAX_CHARS + 64);
    const full = fs.readFileSync(result.outputPath, "utf8");
    expect(full.length).toBeGreaterThan(30_000);
    expect(result.output.length).toBeLessThanOrEqual(40_000 + 200);
    const binary = await runBash({
      ...options,
      command: "printf '\\x00\\x01\\x02binary'",
    });
    expect(binary.output).toContain("[binary output:");
    expect(looksBinary(Buffer.from([0, 1, 2]))).toBe(true);
    expect(truncateMiddle("a".repeat(100), 10, "/tmp/x")).toContain("truncated");
  });

  it("kills the process group on timeout and cancellation", async () => {
    const root = tempDir("orbit-sandbox-kill-");
    const options = bashOptions(root);
    const timed = await runBash({
      ...options,
      command: "sleep 30 & sleep 30",
      timeoutS: 1,
    });
    expect(timed.timedOut).toBe(true);
    expect(timed.output).toContain("timeout");
    const controller = new AbortController();
    const cancelledPromise = runBash({
      ...options,
      command: "sleep 30",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(cancelledPromise).rejects.toMatchObject({ name: "CancelledError" });
  });

  it("rejects missing working directory and unavailable sandbox", async () => {
    const root = tempDir("orbit-sandbox-invalid-");
    const options = bashOptions(root);
    await expect(
      runBash({ ...options, cwd: path.join(root, "missing") }),
    ).rejects.toThrow("working directory");
    await expect(
      runBash({ ...options, sandboxExecPath: "/missing/sandbox-exec" }),
    ).rejects.toThrow(/沙箱不可用|sandbox-exec/);
  });
});

describe("shell environment policy", () => {
  it("filters secrets by default and merges explicit policy", () => {
    const env = {
      PATH: "/bin",
      HOME: "/home/x",
      OPENAI_API_KEY: "sk-secret",
      MY_TOKEN: "tok",
      CUSTOM_SECRET: "sec",
      SAFE: "value",
    };
    const filtered = filterEnvironment(env, { inherit: "all" });
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.MY_TOKEN).toBeUndefined();
    expect(filtered.CUSTOM_SECRET).toBeUndefined();
    expect(filtered.SAFE).toBe("value");
    const optedIn = filterEnvironment(env, {
      inherit: "all",
      ignore_default_excludes: true,
    });
    expect(optedIn.OPENAI_API_KEY).toBe("sk-secret");
    const core = filterEnvironment(env, { inherit: "core", include_only: ["HOME", "SAFE"] });
    expect(core).toEqual({ HOME: "/home/x" });
    const set = filterEnvironment(env, { inherit: "none", set: { FOO: "bar" } });
    expect(set).toEqual({ FOO: "bar" });
  });
});

describe("approval gate", () => {
  it("classifies read-only, network and outside writes", () => {
    const cwd = "/workspace";
    expect(analyzeCommand("ls -la", cwd, [cwd])).toMatchObject({
      readOnly: true,
      writes: false,
      network: false,
    });
    expect(analyzeCommand("echo hi > file.txt", cwd, [cwd])).toMatchObject({
      writes: true,
    });
    expect(analyzeCommand("curl https://example.com", cwd, [cwd]).network).toBe(true);
    expect(analyzeCommand("touch /etc/passwd", cwd, [cwd]).writeRoots).toContain("/etc");
    expect(analyzeCommand("node -e 'process.exit(0)'", cwd, [cwd]).readOnly).toBe(false);
    expect(analyzeCommand("sed -n 1p file", cwd, [cwd]).readOnly).toBe(true);
    expect(analyzeCommand("sed -i s/a/b/ file", cwd, [cwd]).readOnly).toBe(false);
  });

  it("auto-approves workspace writes under on-request and denies network escalation without approval", async () => {
    const requests: unknown[] = [];
    const gate = new ApprovalGate((req) => {
      requests.push(req);
      queueMicrotask(() => gate.respond(req.approvalId, "decline"));
    });
    const auto = await gate.authorizeBash({
      sessionId: "s1",
      runtimeId: "rt",
      taskId: "t",
      command: "echo hi > build.txt",
      cwd: "/workspace",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      writableRoots: ["/workspace", "/tmp"],
      networkAccess: false,
      signal: new AbortController().signal,
    });
    expect(auto.decision).toBe("auto");
    const declined = await gate.authorizeBash({
      sessionId: "s1",
      runtimeId: "rt",
      taskId: "t",
      command: "curl https://example.com",
      cwd: "/workspace",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      writableRoots: ["/workspace", "/tmp"],
      networkAccess: false,
      signal: new AbortController().signal,
    });
    expect(declined.decision).toBe("decline");
    expect(requests).toHaveLength(1);
    expect((requests[0] as { kind: string }).kind).toBe("commandExecution");
  });

  it("accept_for_session grants only the requested capability scope", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const gate = new ApprovalGate((req) => {
      requests.push(req as unknown as Record<string, unknown>);
      queueMicrotask(() => gate.respond(req.approvalId, "accept_for_session"));
    });
    const input = {
      sessionId: "s2",
      runtimeId: "rt",
      taskId: "t",
      command: "curl https://example.com",
      cwd: "/workspace",
      approvalPolicy: "on-request" as const,
      sandboxMode: "workspace-write" as const,
      writableRoots: ["/workspace", "/tmp"],
      networkAccess: false,
      signal: new AbortController().signal,
    };
    const first = await gate.authorizeBash(input);
    expect(first.decision).toBe("accept_for_session");
    const second = await gate.authorizeBash(input);
    expect(second.decision).toBe("auto");
    // A different capability (writing outside the workspace) is not covered.
    const writeGate: ApprovalGate = new ApprovalGate((req) => {
      queueMicrotask(() => writeGate.respond(req.approvalId, "decline"));
    });
    const output = await writeGate.authorizeBash({
      ...input,
      command: `touch /outside/file`,
      sessionId: "s3",
    });
    expect(output.decision).toBe("decline");
    expect(requests).toHaveLength(1);
  });

  it("untrusted policy requires approval for anything beyond a read-only whitelist", async () => {
    const gate = new ApprovalGate((req) => {
      queueMicrotask(() => gate.respond(req.approvalId, "decline"));
    });
    const read = await gate.authorizeBash({
      sessionId: "s4",
      runtimeId: "rt",
      taskId: "t",
      command: "ls",
      cwd: "/workspace",
      approvalPolicy: "untrusted",
      sandboxMode: "workspace-write",
      writableRoots: ["/workspace", "/tmp"],
      networkAccess: false,
      signal: new AbortController().signal,
    });
    expect(read.decision).toBe("auto");
    const write = await gate.authorizeBash({
      sessionId: "s4",
      runtimeId: "rt",
      taskId: "t",
      command: "touch file",
      cwd: "/workspace",
      approvalPolicy: "untrusted",
      sandboxMode: "workspace-write",
      writableRoots: ["/workspace", "/tmp"],
      networkAccess: false,
      signal: new AbortController().signal,
    });
    expect(write.decision).toBe("decline");
  });

  it("must not drop sandbox for never policy", async () => {
    const gate = new ApprovalGate(() => {
      throw new Error("should not ask");
    });
    const result = await gate.authorizeBash({
      sessionId: "s5",
      runtimeId: "rt",
      taskId: "t",
      command: "curl https://example.com",
      cwd: "/workspace",
      approvalPolicy: "never",
      sandboxMode: "read-only",
      writableRoots: [],
      networkAccess: false,
      signal: new AbortController().signal,
    });
    expect(result.decision).toBe("auto");
    expect(result.permissions).toEqual({});
  });
});

describe("tool registry", () => {
  it("routes bash through approval and returns structured orbit tool results", async () => {
    const root = tempDir("orbit-registry-");
    const decisions: string[] = [];
    const gate = new ApprovalGate((req) => {
      decisions.push(req.approvalId);
      queueMicrotask(() => gate.respond(req.approvalId, "accept"));
    });
    const registry = new ToolRegistry({
      sessionId: "s",
      runtimeId: "rt",
      taskId: "t",
      cwd: root,
      sandboxMode: "workspace-write",
      approvalPolicy: "on-request",
      writableRoots: [root],
      deniedWriteRoots: [],
      networkAccess: false,
      envOverrides: {},
      shellEnvironmentPolicy: null,
      outputDir: path.join(root, "out"),
      turn: () => 1,
      signal: new AbortController().signal,
      approvalGate: gate,
      orbit: {
        visibility: {
          reportOnly: false,
          botCoordinator: true,
          taskSession: false,
        },
        execute: async () => ({ ok: true }),
      },
    });
    expect(registry.specs().map((spec) => spec.name)).toContain("orbit_list_sessions");
    expect(registry.specs().map((spec) => spec.name)).toContain("bash");
    const events: string[] = [];
    const result = await registry.execute(
      "bash",
      { command: "echo hi", description: "Print hi" },
      {
        onStart: () => events.push("start"),
        onOutput: (chunk) => events.push(`out:${chunk.trim()}`),
        onEnd: (info) => events.push(`end:${info.status}`),
      },
      1,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain("hi");
    expect(events).toContain("end:completed");
    const missingDescription = await registry.execute(
      "bash",
      { command: "echo hi" },
      { onStart() {}, onOutput() {}, onEnd() {} },
      2,
    );
    expect(missingDescription.isError).toBe(true);
    const orbitResult = await registry.execute(
      "orbit_list_sessions",
      {},
      { onStart() {}, onOutput() {}, onEnd() {} },
      3,
    );
    expect(orbitResult).toEqual({ output: JSON.stringify({ ok: true }), isError: false });
    expect(await registry.execute(
      "orbit_missing",
      {},
      { onStart() {}, onOutput() {}, onEnd() {} },
      4,
    )).toMatchObject({ isError: true });
    void decisions;
    void ({} as RequestedPermissions);
  });
});
