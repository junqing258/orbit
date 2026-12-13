import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  CodexAppServerAdapter,
  adapterInternals,
  type AgentEvent,
} from "./adapter";
import { detectCodexBinary } from "./detect";
import { computeConfigVersion } from "../providers/ccswitch";
import type {
  CreateSessionReq,
  RuntimeSpawnSpec,
  SendTurnReq,
  TaskStatus,
} from "../types";

const REPO_ROOT = process.cwd();
const MOCK = path.join(REPO_ROOT, "testkit", "mock-codex.mjs");
const adapters: CodexAppServerAdapter[] = [];
const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    for (const runtime of ["rt-a", "rt-b", "rt", "rt-basic", "rt-appr", "rt-slow"]) {
      await adapter.stop(runtime).catch(() => undefined);
    }
  }
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function spawnSpec(
  runtimeId: string,
  providerId: string,
  baseUrl: string,
  apiKey: string,
  envOverrides: Record<string, string> = {},
): RuntimeSpawnSpec {
  return {
    runtimeId,
    agentType: "codex",
    providerId,
    configVersion: computeConfigVersion(baseUrl, "gpt-5.3-codex", apiKey),
    executablePath: MOCK,
    baseUrl,
    apiKey,
    envOverrides,
    models: [],
  };
}

function createReq(sessionId: string, extra: Partial<CreateSessionReq> = {}): CreateSessionReq {
  return {
    sessionId,
    cwd: "/tmp",
    model: null,
    approvalPolicy: null,
    sandboxMode: null,
    developerInstructions: null,
    writableRoots: [],
    ...extra,
  };
}

function turnReq(
  sessionId: string,
  nativeSessionId: string,
  taskId: string,
  prompt: string,
): SendTurnReq {
  return {
    sessionId,
    nativeSessionId,
    taskId,
    prompt,
    model: null,
    reasoningEffort: null,
    approvalPolicy: null,
    sandboxMode: null,
    writableRoots: [],
    attachments: [],
  };
}

async function collectUntil(
  events: AsyncIterable<AgentEvent>,
  predicate: (event: AgentEvent, collected: AgentEvent[]) => boolean,
  timeoutMs = 5_000,
): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  const iterator = events[Symbol.asyncIterator]();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      iterator.next(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
    ]);
    if (!next || next.done) continue;
    collected.push(next.value);
    if (predicate(next.value, collected)) return collected;
  }
  throw new Error(`timed out after ${collected.length} events`);
}

describe("CodexAppServerAdapter", () => {
  it("detects the mock binary and its version", async () => {
    const info = await detectCodexBinary(MOCK);
    expect(info.found).toBe(true);
    expect(info.version).toBe("codex-cli 0.175.0-mock");
    const missing = await detectCodexBinary("/tmp/definitely-missing-codex");
    expect(missing.found).toBe(false);
    expect(missing.message).toContain("自定义 Codex 路径不存在");
  });

  it("streams a turn and does not echo user items as assistant messages", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    const events = adapter.subscribeEvents();
    await adapter.start(
      spawnSpec("rt-basic", "prov-1", "https://api.example.com/v1", "sk-111"),
    );
    const session = await adapter.createSession("rt-basic", createReq("sess-1"));
    const turn = await adapter.sendTurn(
      "rt-basic",
      turnReq("sess-1", session.nativeSessionId, "task-1", "say hello"),
    );
    expect(turn.nativeTurnId.startsWith("turn-mock-")).toBe(true);

    const collected = await collectUntil(
      events,
      (event) =>
        event.kind === "task_status_changed" &&
        event.status === ("completed" as TaskStatus),
    );
    const streamed = collected
      .filter((event) => event.kind === "stream_delta")
      .map((event) => event.delta.delta)
      .join("");
    expect(streamed).toBe("Hello from mock Codex!");
    expect(
      collected.some(
        (event) => event.kind === "item_upsert" && event.item.msgType === "userMessage",
      ),
    ).toBe(false);
    await expect(
      adapter.resumeSession("rt-basic", "missing-rollout-id"),
    ).rejects.toThrow(/no rollout found/i);
    events.close();
    await adapter.stop("rt-basic");
  });

  it("round-trips an approval decision", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    const events = adapter.subscribeEvents();
    await adapter.start(
      spawnSpec("rt-appr", "prov-1", "https://api.example.com/v1", "sk-111"),
    );
    const session = await adapter.createSession(
      "rt-appr",
      createReq("sess-appr", { approvalPolicy: "on-request" }),
    );
    await adapter.sendTurn(
      "rt-appr",
      turnReq("sess-appr", session.nativeSessionId, "task-appr", "[APPROVAL] clean cache"),
    );
    const output: string[] = [];
    let sawApproval = false;
    await collectUntil(events, (event) => {
      if (event.kind === "approval_requested") {
        sawApproval = true;
        void adapter.respondApproval(event.request.runtimeId, {
          approvalId: event.request.approvalId,
          decision: "accept",
        });
      }
      if (event.kind === "stream_delta") output.push(event.delta.delta);
      return (
        sawApproval &&
        event.kind === "task_status_changed" &&
        event.status === "completed"
      );
    });
    expect(output.join("")).toBe("approval=accept");
    events.close();
    await adapter.stop("rt-appr");
  });

  it("interrupts a slow turn", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    const events = adapter.subscribeEvents();
    await adapter.start(
      spawnSpec("rt-slow", "prov-1", "https://api.example.com/v1", "sk-111"),
    );
    const session = await adapter.createSession("rt-slow", createReq("sess-slow"));
    const turn = await adapter.sendTurn(
      "rt-slow",
      turnReq("sess-slow", session.nativeSessionId, "task-slow", "[SLOW] stream"),
    );
    let interrupted = false;
    let sentInterrupt = false;
    await collectUntil(events, (event) => {
      if (event.kind === "stream_delta" && !sentInterrupt) {
        sentInterrupt = true;
        void adapter.interruptTurn("rt-slow", turn.nativeTurnId);
      }
      if (event.kind === "task_status_changed" && event.status === "interrupted") {
        interrupted = true;
      }
      return interrupted;
    });
    expect(interrupted).toBe(true);
    events.close();
    await adapter.stop("rt-slow");
  });

  it("isolates provider environments and contains crashes", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    const events = adapter.subscribeEvents();
    await adapter.start(
      spawnSpec("rt-a", "prov-a", "https://provider-a.local/v1", "sk-aaaa"),
    );
    await adapter.start(
      spawnSpec("rt-b", "prov-b", "https://provider-b.local/v1", "sk-bbbbbbbb"),
    );
    const sessionA = await adapter.createSession("rt-a", createReq("sa"));
    const sessionB = await adapter.createSession("rt-b", createReq("sb"));
    await adapter.sendTurn(
      "rt-a",
      turnReq("sa", sessionA.nativeSessionId, "ta", "[ENV]"),
    );
    await adapter.sendTurn(
      "rt-b",
      turnReq("sb", sessionB.nativeSessionId, "tb", "[ENV]"),
    );
    const outputs = new Map<string, string>();
    await collectUntil(
      events,
      (event) => {
        if (event.kind === "stream_delta") {
          outputs.set(
            event.delta.sessionId,
            (outputs.get(event.delta.sessionId) ?? "") + event.delta.delta,
          );
        }
        return outputs.size >= 2;
      },
      5_000,
    );
    expect(outputs.get(sessionA.nativeSessionId)).toBe(
      "base=https://provider-a.local/v1;key_len=7",
    );
    expect(outputs.get(sessionB.nativeSessionId)).toBe(
      "base=https://provider-b.local/v1;key_len=11",
    );
    await adapter.sendTurn(
      "rt-a",
      turnReq("sa", sessionA.nativeSessionId, "ta-crash", "[CRASH]"),
    );
    let failed = false;
    await collectUntil(events, (event) => {
      if (
        event.kind === "runtime_status_changed" &&
        event.runtimeId === "rt-a" &&
        event.status === "failed"
      ) {
        failed = true;
      }
      return failed;
    }, 3_000);
    expect(failed).toBe(true);
    await expect(
      adapter.sendTurn("rt-b", turnReq("sb", sessionB.nativeSessionId, "tb-2", "alive")),
    ).resolves.toBeTruthy();
    events.close();
    await adapter.stop("rt-b");
  });

  it("reads every model-list page", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    await adapter.start(
      spawnSpec("rt", "official", "https://api.openai.com/v1", ""),
    );
    const models = await adapter.listModels("rt");
    expect(models.map((model) => model.id)).toEqual([
      "account-model",
      "second-model",
    ]);
    expect(models[0].displayName).toBe("Account model");
    expect(models[0].reasoningLevels).toEqual(["high"]);
    await adapter.stop("rt");
  });

  it("recovers provider switches from an active-writer conflict", async () => {
    const lockDir = tempDir("orbit-writers-");
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    for (const runtime of ["writer-a", "writer-b"]) {
      await adapter.start(
        spawnSpec(runtime, runtime, "https://api.example.com/v1", "sk-test", {
          MOCK_WRITER_DIR: lockDir,
        }),
      );
    }
    let native: { nativeSessionId: string } = await adapter.createSession(
      "writer-a",
      createReq("writer-session"),
    );
    for (const runtime of ["writer-b", "writer-a", "writer-b"]) {
      const resumed = await adapter.resumeSession(runtime, native.nativeSessionId);
      expect(resumed.nativeSessionId).not.toBe(native.nativeSessionId);
      const attached = await adapter.resumeSession(runtime, resumed.nativeSessionId);
      expect(attached.nativeSessionId).toBe(resumed.nativeSessionId);
      await adapter.sendTurn(
        runtime,
        turnReq(
          "writer-session",
          resumed.nativeSessionId,
          `continued-${resumed.nativeSessionId}`,
          "continue queued message",
        ),
      );
      native = { nativeSessionId: resumed.nativeSessionId };
    }
    await adapter.stop("writer-a");
    await adapter.stop("writer-b");
  });

  it("attaches MCP session tools to new and resumed threads", async () => {
    const adapter = new CodexAppServerAdapter();
    adapters.push(adapter);
    const url = "http://127.0.0.1:18421/mcp/test-scope";
    const spec = spawnSpec(
      "rt-a",
      "prov-1",
      "https://api.example.com/v1",
      "sk-test",
      { MOCK_MCP_URL: url },
    );
    await adapter.start(spec);
    const config = { "mcp_servers.orbit_sessions": { url, enabled: true } };
    adapter.configureSessionTools("rt-a", "orbit-session", config);
    const native = await adapter.createSession(
      "rt-a",
      createReq("orbit-session", {
        developerInstructions: "Use Orbit tools for session management",
      }),
    );
    adapter.configureSessionTools("rt-a", native.nativeSessionId, config);
    const resumed = await adapter.resumeSessionWithOptions(
      "rt-a",
      native.nativeSessionId,
      "same-session tools",
      [],
    );
    expect(resumed.nativeSessionId).toBe(native.nativeSessionId);
    const events = adapter.subscribeEvents();
    await adapter.sendTurn(
      "rt-a",
      turnReq(
        "orbit-session",
        native.nativeSessionId,
        "one-turn",
        "[ONE_MODEL_TURN] 普通消息",
      ),
    );
    await collectUntil(
      events,
      (event) => event.kind === "task_status_changed" && event.status === "completed",
    );
    events.close();
    await adapter.stop("rt-a");
  });

  it("rejects fork boundaries that include later or incomplete turns", () => {
    expect(
      adapterInternals.validateForkBoundary(
        { thread: { turns: [{ id: "one", status: "completed" }] } },
        "one",
      ),
    ).toBeUndefined();
    expect(() =>
      adapterInternals.validateForkBoundary(
        { thread: { turns: [{ id: "one" }, { id: "two" }] } },
        "one",
      ),
    ).toThrow();
    expect(() =>
      adapterInternals.validateForkBoundary(
        { thread: { turns: [{ id: "one", status: "inProgress" }] } },
        "one",
      ),
    ).toThrow();
  });
});
