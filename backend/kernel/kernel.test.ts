import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { dispatch } from "../commands";
import { AppState, NoopEventSink } from "../state";
import { OrbitDb } from "../storage/db";
import { CredentialStore } from "../storage/credentials";
import { BotGateway } from "../bot/gateway";
import { spawnEventBridge } from "../events";
import { toServerConfig } from "../static/manager";
import { startMockLlm, type MockLlmServer } from "../../testkit/mock-llm-server";
import type { Provider, ProviderModel, ProviderTestResult, Session } from "../types";

const roots: string[] = [];
const servers: MockLlmServer[] = [];
const states: AppState[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function setup(apiFormat: "openai-responses" | "openai-chat" | "anthropic") {
  const root = tempDir("orbit-kernel-");
  const homeDir = path.join(root, "home");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const mock = await startMockLlm();
  servers.push(mock);
  const db = OrbitDb.openInMemory();
  const state = AppState.initializeWithDb(new NoopEventSink(), db, homeDir);
  states.push(state);
  state.botGateway = new BotGateway();
  await state.staticServer.applyConfig(
    toServerConfig({ ...state.db.loadSettings().staticServer, enabled: false }),
  );
  const provider: Provider = {
    id: "mock",
    name: "Mock",
    source: "custom",
    agentType: "codex",
    baseUrl: mock.baseUrl,
    credentialRef: "mock-cred",
    hasCredential: true,
    defaultModel: "mock-model",
    models: [
      {
        id: "mock-model",
        displayName: "Mock Model",
        reasoningLevels: ["low", "medium", "high"],
        contextWindow: 128000,
        autoCompactTokenLimit: null,
      },
    ],
    icon: null,
    iconColor: null,
    configVersion: "v1",
    enabled: true,
    updatedAt: 0,
    apiFormat,
    authMode: apiFormat === "anthropic" ? "x-api-key" : "bearer",
  };
  state.credentials.setSecret("mock-cred", "sk-mock-test");
  state.db.upsertCustomProvider(provider);
  const workspace = state.db.addWorkspace("Workspace", workspaceDir);
  spawnEventBridge(state);
  return { root, homeDir, workspaceDir, mock, db, state, workspace, provider };
}

async function startMockSearchServer(): Promise<{
  url: string;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        headers: { ...request.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          results: [
            {
              title: "Orbit",
              url: "https://example.com/orbit",
              content: "Agent workspace",
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/search`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createOrbitSession(
  ctx: Awaited<ReturnType<typeof setup>>,
  title = "测试会话",
): Promise<Session> {
  return ctx.db.createSession(
    ctx.workspace.id,
    title,
    "codex",
    "mock",
    "mock-model",
    "medium",
  );
}

async function call<T>(
  state: AppState,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const result = await dispatch(state, cmd, args);
  if (!result) throw new Error(`unknown command ${cmd}`);
  if (!result.ok) throw new Error(result.error);
  return result.data as T;
}

async function waitForTask(
  state: AppState,
  sessionId: string,
  taskId: string,
  timeoutMs = 8000,
): Promise<{ status: string; error: string | null }> {
  void sessionId;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const taskRow = state.db.getTask(taskId);
    if (taskRow && taskRow.status !== "running") {
      if (taskRow.status === "completed") {
        // Ensure the service stored the native turn id and the event bridge
        // persisted the final message before tests inspect history.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return { status: taskRow.status, error: taskRow.errorMessage };
    }
    if (Date.now() > deadline) {
      throw new Error(`task ${taskId} did not finish in time`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const state of states.splice(0)) {
    try {
      await state.shutdownBackgroundServices();
      state.db.close();
    } catch {
      // Ignore.
    }
  }
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Orbit kernel", () => {
  it.each(["openai-responses", "openai-chat", "anthropic"] as const)(
    "streams a turn over %s",
    async (format) => {
      const ctx = await setup(format);
      const session = await createOrbitSession(ctx);
      const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
        input: { sessionId: session.id, prompt: "[REPLY]hello kernel" },
      });
      const result = await waitForTask(ctx.state, session.id, sent.taskId);
      expect(result).toEqual({ status: "completed", error: null });
      const messages = ctx.db.listMessages(session.id, null, 100);
      const assistant = messages.find(
        (item) =>
          item.role === "assistant" &&
          (item.msgType === "agentMessage" || item.msgType === "text"),
      );
      expect(assistant).toBeTruthy();
      expect((assistant!.content as Record<string, unknown>).text).toBe("hello kernel");
      expect((assistant!.content as Record<string, unknown>).phase).toBe("final_answer");
      expect(ctx.mock.requests).toHaveLength(1);
      const transcript = JSON.parse(
        fs.readFileSync(
          path.join(ctx.root, "home", ".orbit", "sessions", session.id, "transcript.json"),
          "utf8",
        ),
      ) as { items: unknown[] };
      expect(transcript.items.length).toBeGreaterThanOrEqual(2);
    },
  );

  it("applies custom system prompt settings from settings_update on the next turn", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const current = ctx.db.loadSettings();
    await call(ctx.state, "settings_update", {
      settings: {
        ...current,
        kernel: {
          ...(current.kernel ?? {}),
          systemPrompt: "CUSTOM_BASE_SYSTEM_PROMPT",
          customInstructions: "CUSTOM_USER_RULES",
          progressUpdates: true,
          progressPrompt: "CUSTOM_PROGRESS_GUIDANCE",
        },
      },
    });
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]prompt applied" },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId);
    expect(result).toEqual({ status: "completed", error: null });
    expect(ctx.mock.requests).toHaveLength(1);
    const instructions = String(
      (ctx.mock.requests[0].body as Record<string, unknown>).instructions ?? "",
    );
    expect(instructions).toContain("CUSTOM_BASE_SYSTEM_PROMPT");
    expect(instructions).toContain("CUSTOM_USER_RULES");
    expect(instructions).toContain("CUSTOM_PROGRESS_GUIDANCE");
    expect(instructions).not.toContain("You are a coding agent working inside Orbit.");
  });

  it("applies active prompt preset and custom bot collaboration policy on the next turn", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const current = ctx.db.loadSettings();
    await call(ctx.state, "settings_update", {
      settings: {
        ...current,
        kernel: {
          ...(current.kernel ?? {}),
          prompts: {
            activePresetId: "preset-strict",
            presets: [
              {
                id: "preset-strict",
                name: "严格审查",
                systemPrompt: "PRESET_BASE_PROMPT",
                customInstructions: "PRESET_CUSTOM_RULE",
                progressUpdates: true,
                progressPrompt: "PRESET_PROGRESS_PROMPT",
                botPolicies: {
                  standard: "PRESET_STANDARD_BOT_POLICY",
                },
              },
            ],
          },
        },
      },
    });
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]preset applied" },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId);
    expect(result).toEqual({ status: "completed", error: null });
    expect(ctx.mock.requests).toHaveLength(1);
    const instructions = String(
      (ctx.mock.requests[0].body as Record<string, unknown>).instructions ?? "",
    );
    expect(instructions).toContain("PRESET_BASE_PROMPT");
    expect(instructions).toContain("PRESET_CUSTOM_RULE");
    expect(instructions).toContain("PRESET_STANDARD_BOT_POLICY");
    expect(instructions).toContain("PRESET_PROGRESS_PROMPT");
    expect(instructions).not.toContain("You are a coding agent working inside Orbit.");
  });

  it("handles half UTF-8 chunks and reasoning streams", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[HALF_UTF8]" },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId);
    expect(result.status).toBe("completed");
    const messages = ctx.db.listMessages(session.id, null, 100);
    expect(
      messages.some(
        (item) =>
          item.msgType === "agentMessage" &&
          (item.content as Record<string, unknown>).text === "你好",
      ),
    ).toBe(true);
  });

  it("retries 500 and rate-limit responses", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[RETRY_500] ok" },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId);
    expect(result).toEqual({ status: "completed", error: null });
    expect(ctx.mock.requests).toHaveLength(2);
  });

  it("runs a bash tool call in the workspace", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: {
        sessionId: session.id,
        prompt: "[TOOL] echo tool-ok > file.txt && cat file.txt",
      },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId);
    expect(result).toEqual({ status: "completed", error: null });
    expect(fs.readFileSync(path.join(ctx.workspaceDir, "file.txt"), "utf8").trim()).toBe(
      "tool-ok",
    );
    const messages = ctx.db.listMessages(session.id, null, 100);
    const command = messages.find((item) => item.msgType === "commandExecution");
    expect(command).toBeTruthy();
    expect((command!.content as Record<string, unknown>).status).toBe("completed");
    expect((command!.content as Record<string, unknown>).exitCode).toBe(0);
    const final = messages.filter(
      (item) =>
        item.msgType === "agentMessage" &&
        (item.content as Record<string, unknown>).phase === "final_answer",
    );
    expect(String((final.at(-1)!.content as Record<string, unknown>).text)).toContain(
      "done:",
    );
  });
});

import type { AgentEvent } from "./interface";
import { COMPACTION_PREFIX } from "./compaction";
import { TranscriptStore } from "./transcript";
import type { AppSettings } from "../types";

function captureEvents(state: AppState): { events: AgentEvent[]; close: () => void } {
  const events: AgentEvent[] = [];
  const stream = state.kernel.subscribeEvents();
  void (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch {
      // Closed.
    }
  })();
  return { events, close: () => stream.close() };
}

function updateKernelSettings(
  state: AppState,
  patch: Partial<AppSettings> & { kernel?: Partial<NonNullable<AppSettings["kernel"]>> },
): void {
  const current = state.db.loadSettings();
  state.db.saveSettings({
    ...current,
    ...patch,
    kernel: { ...(current.kernel ?? {}), ...(patch.kernel ?? {}) },
  });
}

async function waitUntil<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Orbit kernel approvals and cancellation", () => {
  it("runs an approved command and declines a command without executing it", async () => {
    const ctx = await setup("openai-responses");
    updateKernelSettings(ctx.state, { approvalPolicy: "untrusted" });
    const session = await createOrbitSession(ctx);
    const approvedPrompt = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: {
        sessionId: session.id,
        prompt: "[APPROVAL] echo approved > approved.txt && cat approved.txt",
      },
    });
    const request = await waitUntil(
      () => ctx.state.pendingApprovalsBySession.get(session.id)?.[0],
    );
    expect(request.kind).toBe("commandExecution");
    expect((request.detail as Record<string, unknown>).command).toContain("touch");
    await call(ctx.state, "agent_respond_approval", {
      runtimeId: request.runtimeId,
      approvalId: request.approvalId,
      decision: "accept",
    });
    expect(await waitForTask(ctx.state, session.id, approvedPrompt.taskId)).toEqual({
      status: "completed",
      error: null,
    });

    const declinedPrompt = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: {
        sessionId: session.id,
        prompt: "[APPROVAL] echo denied > declined.txt",
      },
    });
    const declined = await waitUntil(
      () => ctx.state.pendingApprovalsBySession.get(session.id)?.[0],
    );
    await call(ctx.state, "agent_respond_approval", {
      runtimeId: declined.runtimeId,
      approvalId: declined.approvalId,
      decision: "decline",
    });
    const declinedTask = await waitForTask(ctx.state, session.id, declinedPrompt.taskId);
    expect(declinedTask.status).toBe("completed");
    const messages = ctx.db.listMessages(session.id, null, 500);
    const declinedCommand = messages
      .filter((item) => item.msgType === "commandExecution")
      .at(-1)!;
    expect((declinedCommand.content as Record<string, unknown>).status).toBe("declined");
    const finalAssistant = messages
      .filter(
        (item) =>
          item.msgType === "agentMessage" &&
          (item.content as Record<string, unknown>).phase === "final_answer",
      )
      .at(-1)!;
    expect(String((finalAssistant.content as Record<string, unknown>).text)).toBe(
      "approval=decline",
    );
  });

  it("cancels a model stream and persists an interrupted terminal state", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const captured = captureEvents(ctx.state);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[SLOW]" },
    });
    await waitUntil(() =>
      captured.events.some(
        (event) => event.kind === "stream_delta" && event.delta.kind === "text",
      ),
    );
    await call(ctx.state, "agent_interrupt_turn", { sessionId: session.id });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "interrupted",
      error: null,
    });
    captured.close();
  });

  it("kills a running shell command on interrupt and records an interrupted tool result", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const started = Date.now();
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[TOOL] sleep 30" },
    });
    await waitUntil(() =>
      ctx.db
        .listMessages(session.id, null, 100)
        .some(
          (item) =>
            item.msgType === "commandExecution" &&
            (item.content as Record<string, unknown>).status === "inProgress",
        ),
    );
    await call(ctx.state, "agent_interrupt_turn", { sessionId: session.id });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "interrupted",
      error: null,
    });
    expect(Date.now() - started).toBeLessThan(5000);
    const store = new TranscriptStore(
      path.join(ctx.root, "home", ".orbit", "sessions", session.id),
      session.id,
    );
    const transcript = store.load();
    const toolResults = transcript.items.filter(
      (item) => item.type === "function_call_output",
    );
    expect(toolResults.some((item) => item.output === "[interrupted]")).toBe(true);
  });
});

describe("Orbit kernel streaming resilience", () => {
  it("isolates a failed stream attempt from the successful retry", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const captured = captureEvents(ctx.state);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[STREAM_FAIL] recovered" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    expect(ctx.mock.requests).toHaveLength(2);
    const textUpserts = captured.events.filter(
      (event) =>
        event.kind === "item_upsert" &&
        event.item.msgType === "agentMessage" &&
        event.item.taskId === sent.taskId,
    );
    expect(textUpserts.length).toBeGreaterThanOrEqual(2);
    const ids = new Set(
      textUpserts.map((event) => event.kind === "item_upsert" ? event.item.nativeItemId : null),
    );
    expect(ids.size).toBeGreaterThanOrEqual(2);
    const failedAttempts = textUpserts.filter(
      (event) =>
        event.kind === "item_upsert" &&
        (event.item.content as Record<string, unknown>).status === "failed",
    );
    expect(failedAttempts.length).toBeGreaterThanOrEqual(1);
    const store = new TranscriptStore(
      path.join(ctx.root, "home", ".orbit", "sessions", session.id),
      session.id,
    );
    const assistantMessages = store
      .load()
      .items.filter((item) => item.role === "assistant");
    expect(assistantMessages).toHaveLength(1);
    captured.close();
  });

  it("retries rate limits using Retry-After", async () => {
    const ctx = await setup("openai-chat");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[RATE_LIMIT]" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    expect(ctx.mock.requests).toHaveLength(2);
  });

  it("fails on a stalled keep-alive stream when retries are disabled", async () => {
    const ctx = await setup("openai-responses");
    updateKernelSettings(ctx.state, {
      kernel: { streamIdleTimeoutMs: 50, streamMaxRetries: 0 },
    });
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[STALL]" },
    });
    const result = await waitForTask(ctx.state, session.id, sent.taskId, 5000);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("did not answer in time");
  });

  it("emits reasoning, final answer and token usage events", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const captured = captureEvents(ctx.state);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REASONING]" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const reasoningDeltas = captured.events.filter(
      (event) => event.kind === "stream_delta" && event.delta.kind === "reasoning",
    );
    expect(reasoningDeltas.length).toBeGreaterThan(0);
    expect(
      captured.events.some(
        (event) =>
          event.kind === "item_upsert" &&
          event.item.msgType === "reasoning" &&
          String((event.item.content as Record<string, unknown>).summary).includes("thinking"),
      ),
    ).toBe(true);
    const usage = captured.events.find((event) => event.kind === "token_usage_updated");
    expect(usage && usage.kind === "token_usage_updated" ? usage.usage : null).toMatchObject({
      sessionId: session.id,
      taskId: sent.taskId,
      contextWindow: 128000,
      cachedInputTokens: 4,
      reasoningOutputTokens: 2,
    });
    expect(
      usage && usage.kind === "token_usage_updated"
        ? usage.usage.usedTokens === usage.usage.inputTokens + usage.usage.outputTokens
        : false,
    ).toBe(true);
    captured.close();
  });
});

describe("Orbit kernel compaction and fork", () => {
  it("compacts old history into a checkpoint and keeps a verifiable generation archive", async () => {
    const ctx = await setup("openai-responses");
    updateKernelSettings(ctx.state, {
      kernel: {
        autoCompact: true,
        compactThresholdTokens: 1,
        keepRecentTokens: 1,
      },
    });
    const session = await createOrbitSession(ctx);
    const first = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]first answer" },
    });
    await waitForTask(ctx.state, session.id, first.taskId);
    const second = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]second answer" },
    });
    expect(await waitForTask(ctx.state, session.id, second.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const sessionDir = path.join(ctx.root, "home", ".orbit", "sessions", session.id);
    const store = new TranscriptStore(sessionDir, session.id);
    const loaded = store.load();
    expect(loaded.items[0].role).toBe("user");
    expect(
      String(
        ((loaded.items[0].content as Record<string, unknown>[])[0] as Record<string, unknown>)
          .text,
      ).startsWith(COMPACTION_PREFIX),
    ).toBe(true);
    expect(loaded.meta.generation).toBeGreaterThanOrEqual(2);
    const manifest = loaded.meta.generations["1"];
    expect(manifest).toBeTruthy();
    expect(fs.existsSync(path.join(sessionDir, manifest.file))).toBe(true);
    const archive = fs.readFileSync(path.join(sessionDir, manifest.file));
    expect(archive.length).toBeGreaterThan(0);
    const journal = fs.readFileSync(
      path.join(sessionDir, "log", "journal.jsonl"),
      "utf8",
    );
    expect(journal).toContain('"kind":"compaction"');
    expect(journal).toContain('"kind":"compaction_start"');
    expect(
      ctx.mock.requests.some((request) => request.rawBody.includes("<conversation>")),
    ).toBe(true);
    const messages = ctx.db.listMessages(session.id, null, 500);
    expect(messages.some((item) => item.msgType === "status")).toBe(true);
    // Forking at the pre-compaction turn reads the archived generation.
    const firstAssistant = messages.find(
      (item) => item.taskId === first.taskId && item.msgType === "agentMessage",
    )!;
    const fork = await call<Session>(ctx.state, "session_fork", {
      sessionId: session.id,
      messageId: firstAssistant.id,
    });
    expect(fork.nativeSessionId).toBe(fork.id);
    const forkStore = new TranscriptStore(
      path.join(ctx.root, "home", ".orbit", "sessions", fork.id),
      fork.id,
    );
    const forkLoaded = forkStore.load();
    expect(forkLoaded.items.length).toBeGreaterThan(0);
    expect(forkLoaded.items.length).toBeLessThan(loaded.items.length + 5);
    expect(JSON.stringify(forkLoaded.items)).not.toContain("Compacted summary");
    // Removing the archive makes a later old-generation fork fail explicitly.
    fs.rmSync(path.join(sessionDir, manifest.file));
    await expect(
      call(ctx.state, "session_fork", {
        sessionId: session.id,
        messageId: firstAssistant.id,
      }),
    ).rejects.toThrow("归档");
  });

  it("force-compacts and retries on a 413 context overflow", async () => {
    const ctx = await setup("openai-responses");
    updateKernelSettings(ctx.state, {
      kernel: {
        autoCompact: false,
        keepRecentTokens: 1,
      },
    });
    const session = await createOrbitSession(ctx);
    const first = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]first answer" },
    });
    await waitForTask(ctx.state, session.id, first.taskId);
    const second = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[OVERFLOW_ONCE] should recover" },
    });
    expect(await waitForTask(ctx.state, session.id, second.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const store = new TranscriptStore(
      path.join(ctx.root, "home", ".orbit", "sessions", session.id),
      session.id,
    );
    expect(
      String(
        ((store.load().items[0].content as Record<string, unknown>[])[0] as Record<
          string,
          unknown
        >).text,
      ).startsWith(COMPACTION_PREFIX),
    ).toBe(true);
    const journal = fs.readFileSync(
      path.join(ctx.root, "home", ".orbit", "sessions", session.id, "log", "journal.jsonl"),
      "utf8",
    );
    expect(journal).toContain('"reason":"overflow"');
  });

  it("forks a session deterministically up to a turn", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const first = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]first answer" },
    });
    await waitForTask(ctx.state, session.id, first.taskId);
    const second = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]second answer" },
    });
    await waitForTask(ctx.state, session.id, second.taskId);
    const messages = ctx.db.listMessages(session.id, null, 500);
    const firstAssistant = messages.find(
      (item) => item.taskId === first.taskId && item.msgType === "agentMessage",
    )!;
    const fork = await call<Session>(ctx.state, "session_fork", {
      sessionId: session.id,
      messageId: firstAssistant.id,
    });
    expect(fork.id).not.toBe(session.id);
    expect(fork.nativeSessionId).toBe(fork.id);
    expect(ctx.db.listMessages(fork.id, null, 500).length).toBeGreaterThan(0);
    const forkDir = path.join(ctx.root, "home", ".orbit", "sessions", fork.id);
    expect(fs.existsSync(path.join(forkDir, "transcript.json"))).toBe(true);
    const forkText = fs.readFileSync(path.join(forkDir, "transcript.json"), "utf8");
    expect(forkText).toContain("first answer");
    expect(forkText).not.toContain("second answer");
    expect(ctx.db.listSessionOperations("pending")).toHaveLength(0);
  });
});

describe("Orbit kernel protocol switching and migration", () => {
  it("converts the transcript when switching provider protocol mid-session", async () => {
    const ctx = await setup("openai-responses");
    const anthropicProvider: Provider = {
      ...ctx.provider,
      id: "mock-anthropic",
      name: "Mock Anthropic",
      apiFormat: "anthropic",
      authMode: "x-api-key",
      credentialRef: "mock-cred-2",
      configVersion: "v2",
    };
    ctx.state.credentials.setSecret("mock-cred-2", "sk-ant-test");
    ctx.db.upsertCustomProvider(anthropicProvider);
    const session = await createOrbitSession(ctx);
    const first = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]first answer" },
    });
    await waitForTask(ctx.state, session.id, first.taskId);
    const second = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: {
        sessionId: session.id,
        prompt: "[REPLY]second answer",
        providerId: "mock-anthropic",
        model: "mock-model",
      },
    });
    expect(await waitForTask(ctx.state, session.id, second.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    expect(ctx.mock.requests).toHaveLength(2);
    expect(ctx.mock.requests[1].path).toContain("/messages");
    expect(ctx.mock.requests[1].headers["x-api-key"]).toBe("sk-ant-test");
    const sessionDir = path.join(ctx.root, "home", ".orbit", "sessions", session.id);
    const store = new TranscriptStore(sessionDir, session.id);
    const loaded = store.load();
    expect(loaded.config.providerFormat).toBe("anthropic");
    expect(loaded.meta.generation).toBeGreaterThanOrEqual(2);
    expect(loaded.meta.generations["1"]).toBeTruthy();
    expect(
      fs.readFileSync(path.join(sessionDir, "log", "journal.jsonl"), "utf8"),
    ).toContain('"kind":"api_switch"');
    const fork = await call<Session>(ctx.state, "session_fork", {
      sessionId: session.id,
      messageId: ctx.db
        .listMessages(session.id, null, 500)
        .find((item) => item.taskId === first.taskId && item.msgType === "agentMessage")!.id,
    });
    expect(fork.nativeSessionId).toBe(fork.id);
  });
});

describe("Orbit kernel integration helpers", () => {
  it("repairs unpaired tool calls when resuming", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sessionDir = path.join(ctx.root, "home", ".orbit", "sessions", session.id);
    const store = new TranscriptStore(sessionDir, session.id);
    store.ensureDirs();
    const meta = store.readMeta();
    store.save(
      [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "old prompt" }],
        },
        {
          type: "function_call",
          call_id: "call_orphan",
          name: "bash",
          arguments: "{}",
        },
      ],
      meta,
      { good: true, force: true },
    );
    ctx.db.updateSessionNativeId(session.id, session.id);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]resumed" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const transcriptText = fs.readFileSync(path.join(sessionDir, "transcript.json"), "utf8");
    expect(transcriptText).toContain("call_orphan");
    expect(transcriptText).toContain("function_call_output");
    expect(transcriptText).toContain("had no result");
  });

  it("stops committing and reports an error when transcript.json was modified externally", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const first = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]first answer" },
    });
    await waitForTask(ctx.state, session.id, first.taskId);
    const transcriptPath = path.join(
      ctx.root,
      "home",
      ".orbit",
      "sessions",
      session.id,
      "transcript.json",
    );
    const externallyEdited = '{"items": [], "external": true}\n';
    fs.writeFileSync(transcriptPath, externallyEdited);
    const second = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]second" },
    });
    const result = await waitForTask(ctx.state, session.id, second.taskId);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("外部修改");
    expect(fs.readFileSync(transcriptPath, "utf8")).toBe(externallyEdited);
  });

  it("executes orbit_* tools in-process and persists mcpToolCall events", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[ORBIT_TOOL]" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const messages = ctx.db.listMessages(session.id, null, 500);
    const toolItem = messages.find((item) => item.msgType === "mcpToolCall");
    expect(toolItem).toBeTruthy();
    expect((toolItem!.content as Record<string, unknown>).tool).toBe("orbit_list_sessions");
    expect((toolItem!.content as Record<string, unknown>).status).toBe("completed");
    const final = messages
      .filter(
        (item) =>
          item.msgType === "agentMessage" &&
          (item.content as Record<string, unknown>).phase === "final_answer",
      )
      .at(-1)!;
    expect(String((final.content as Record<string, unknown>).text)).toContain("orbit:{");
    expect(ctx.mock.requests).toHaveLength(2);
  });

  it("executes web_search when enabled and persists webSearch activity", async () => {
    const ctx = await setup("openai-responses");
    const search = await startMockSearchServer();
    try {
      const settings = ctx.state.db.loadSettings();
      ctx.state.db.saveSettings({
        ...settings,
        kernel: {
          ...(settings.kernel ?? {}),
          webSearch: {
            enabled: true,
            provider: "tavily",
            maxResults: 2,
            timeoutMs: 5000,
            endpoint: search.url,
          },
        },
      });
      ctx.state.credentials.setSecret(
        CredentialStore.makeWebSearchRef("tavily"),
        "tvly-kernel-test",
      );
      const session = await createOrbitSession(ctx);
      const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
        input: { sessionId: session.id, prompt: "[WEB_SEARCH] orbit agent" },
      });
      const result = await waitForTask(ctx.state, session.id, sent.taskId);
      expect(result).toEqual({ status: "completed", error: null });
      const tools = ctx.mock.requests[0].body.tools as Array<Record<string, unknown>>;
      expect(tools.map((tool) => tool.name)).toContain("web_search");
      const messages = ctx.db.listMessages(session.id, null, 200);
      const item = messages.find((message) => message.msgType === "webSearch");
      expect(item).toBeTruthy();
      const content = item!.content as Record<string, unknown>;
      expect(content.query).toBe("orbit agent");
      expect(content.status).toBe("completed");
      expect(String(content.text)).toContain("https://example.com/orbit");
      const final = messages
        .filter(
          (message) =>
            message.msgType === "agentMessage" &&
            (message.content as Record<string, unknown>).phase === "final_answer",
        )
        .at(-1)!;
      const finalText = String((final.content as Record<string, unknown>).text);
      expect(finalText).toContain("websearch:");
      expect(finalText).toContain("Orbit");
      expect(search.requests).toHaveLength(1);
      expect(search.requests[0].headers.authorization).toBe("Bearer tvly-kernel-test");
      expect(ctx.mock.requests).toHaveLength(2);
    } finally {
      await search.close();
      ctx.state.credentials.deleteSecret(CredentialStore.makeWebSearchRef("tavily"));
    }
  });

  it("does not offer web_search when it is disabled", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]hello" },
    });
    expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
      status: "completed",
      error: null,
    });
    const tools = ctx.mock.requests[0].body.tools as Array<Record<string, unknown>>;
    expect(tools.map((tool) => tool.name)).not.toContain("web_search");
  });

  it("discovers and probes models and generates a suggestion through the kernel provider", async () => {
    const ctx = await setup("openai-chat");
    const session = await createOrbitSession(ctx);
    const models = await call<ProviderModel[]>(ctx.state, "provider_list_models", {
      providerId: "mock",
    });
    expect(models.map((model) => model.id)).toEqual(
      expect.arrayContaining(["mock-model", "mock-model-2"]),
    );
    const mockModel2 = models.find((model) => model.id === "mock-model-2");
    expect(mockModel2?.displayName).toBe("Mock Model 2");
    expect(mockModel2?.contextWindow).toBeNull();
    expect(models.find((model) => model.id === "mock-model")?.contextWindow).toBe(128000);
    const probe = await call<ProviderTestResult>(ctx.state, "provider_test", {
      providerId: "mock",
    });
    expect(probe.ok).toBe(true);
    expect(probe.statusCode).toBe(200);
    ctx.mock.replyOverride = '{"suggestion":"补充边界测试"}';
    const suggestion = await call<string | null>(ctx.state, "session_suggest_next_step", {
      sessionId: session.id,
      context: [
        { role: "user", text: "实现功能" },
        { role: "assistant", text: "已完成主体" },
      ],
    });
    expect(suggestion).toBe("补充边界测试");
  });
});


describe("Orbit kernel protocol tool calls and reasoning", () => {
  it.each(["openai-responses", "openai-chat", "anthropic"] as const)(
    "round-trips a bash tool call over %s",
    async (format) => {
      const ctx = await setup(format);
      const session = await createOrbitSession(ctx);
      const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
        input: {
          sessionId: session.id,
          prompt: "[TOOL] echo cross-protocol > result.txt && cat result.txt",
        },
      });
      expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
        status: "completed",
        error: null,
      });
      expect(ctx.mock.requests).toHaveLength(2);
      expect(ctx.mock.requests[1].path).toContain(
        format === "anthropic" ? "/messages" : format === "openai-chat" ? "/chat/completions" : "/responses",
      );
      expect(fs.readFileSync(path.join(ctx.workspaceDir, "result.txt"), "utf8").trim()).toBe(
        "cross-protocol",
      );
      if (format === "anthropic") {
        expect(ctx.mock.requests[1].headers["x-api-key"]).toBe("sk-mock-test");
        expect(JSON.stringify(ctx.mock.requests[1].body)).toContain("tool_result");
      } else {
        expect(ctx.mock.requests[1].headers.authorization).toBe("Bearer sk-mock-test");
      }
      const final = ctx.db
        .listMessages(session.id, null, 500)
        .filter(
          (item) =>
            item.msgType === "agentMessage" &&
            (item.content as Record<string, unknown>).phase === "final_answer",
        )
        .at(-1)!;
      expect(String((final.content as Record<string, unknown>).text)).toContain(
        "cross-protocol",
      );
      expect((final.content as Record<string, unknown>).status).toBe("completed");
    },
  );

  it.each(["openai-chat", "anthropic"] as const)(
    "streams reasoning over %s",
    async (format) => {
      const ctx = await setup(format);
      const session = await createOrbitSession(ctx);
      const captured = captureEvents(ctx.state);
      const sent = await call<{ taskId: string }>(ctx.state, "agent_send_turn", {
        input: { sessionId: session.id, prompt: "[REASONING]" },
      });
      expect(await waitForTask(ctx.state, session.id, sent.taskId)).toEqual({
        status: "completed",
        error: null,
      });
      const reasoning = ctx.db
        .listMessages(session.id, null, 500)
        .find((item) => item.msgType === "reasoning");
      expect(reasoning).toBeTruthy();
      expect(String((reasoning!.content as Record<string, unknown>).summary)).toContain(
        "thinking",
      );
      expect(
        captured.events.some(
          (event) =>
            event.kind === "stream_delta" && event.delta.kind === "reasoning",
        ),
      ).toBe(true);
      captured.close();
    },
  );
});


describe("Orbit kernel scheduling", () => {
  it("serializes turns for the same session in FIFO order", async () => {
    const ctx = await setup("openai-responses");
    const session = await createOrbitSession(ctx);
    const adapter = ctx.state.kernel;
    const runtimeId = "rt-fifo";
    await adapter.start({
      runtimeId,
      agentType: "codex",
      providerId: "mock",
      configVersion: "v1",
      executablePath: "",
      baseUrl: ctx.mock.baseUrl,
      apiKey: "sk-mock-test",
      envOverrides: {},
      models: ctx.provider.models,
      apiFormat: "openai-responses",
      authMode: "bearer",
      defaultModel: "mock-model",
    });
    await adapter.createSession(runtimeId, {
      sessionId: session.id,
      cwd: ctx.workspaceDir,
      model: "mock-model",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      developerInstructions: null,
      writableRoots: [ctx.workspaceDir],
    });
    const captured = captureEvents(ctx.state);
    const makeReq = (taskId: string, prompt: string) => ({
      sessionId: session.id,
      nativeSessionId: session.id,
      taskId,
      prompt,
      model: "mock-model",
      reasoningEffort: "medium",
      approvalPolicy: "on-request",
      sandboxMode: "workspace-write",
      writableRoots: [ctx.workspaceDir],
      attachments: [],
    });
    await adapter.sendTurn(runtimeId, makeReq("task-fifo-1", "[REPLY]one"));
    await adapter.sendTurn(runtimeId, makeReq("task-fifo-2", "[REPLY]two"));
    const statuses = await waitUntil(() => {
      const terminals = captured.events.filter(
        (event): event is Extract<AgentEvent, { kind: "task_status_changed" }> =>
          event.kind === "task_status_changed",
      );
      return terminals.length >= 2 ? terminals : null;
    });
    expect(statuses.map((event) => event.taskId)).toEqual([
      "task-fifo-1",
      "task-fifo-2",
    ]);
    expect(statuses.every((event) => event.status === "completed")).toBe(true);
    expect(ctx.mock.requests).toHaveLength(2);
    captured.close();
  });
});
