import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startBackend, type BackendHandle } from "./transport";
import { OrbitDb } from "./storage/db";
import { handleInboundMessage } from "./bot/service";
import { ensureDefaultWechatChannel } from "./bot/runtime";
import { BotGateway } from "./bot/gateway";
import { executeTool } from "./bot/session-tool-service";
import { startMockLlm, type MockLlmServer } from "../testkit/mock-llm-server";

const roots: string[] = [];
const handles: BackendHandle[] = [];
const mocks: MockLlmServer[] = [];
let originalHome: string | undefined;

function tempRoot(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

beforeEach(() => {
  originalHome = process.env.HOME;
});

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.shutdown().catch(() => undefined);
  }
  for (const mock of mocks.splice(0)) {
    await mock.close().catch(() => undefined);
  }
  if (originalHome !== undefined) process.env.HOME = originalHome;
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

async function rpc<T>(
  handle: BackendHandle,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(`${handle.url}/rpc`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${handle.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ cmd, args }),
  });
  const body = (await response.json()) as {
    ok: boolean;
    data?: T;
    error?: string;
  };
  if (!body.ok) throw new Error(body.error ?? `RPC ${cmd} failed`);
  return body.data as T;
}

interface Envelope {
  event: string;
  payload: unknown;
  seq: number;
}

async function openEvents(handle: BackendHandle, token = handle.token) {
  const socket = new WebSocket(
    `${handle.url.replace(/^http/, "ws")}/events`,
  );
  const queue: Envelope[] = [];
  const waiters: Array<(value: Envelope) => void> = [];
  socket.on("message", (data) => {
    const envelope = JSON.parse(data.toString()) as Envelope;
    const waiter = waiters.shift();
    if (waiter) waiter(envelope);
    else queue.push(envelope);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ token }));
  const closed = new Promise<{ code: number }>((resolve) => {
    socket.once("close", (code) => resolve({ code }));
  });
  const next = async (timeoutMs = 5_000): Promise<Envelope> => {
    if (queue.length > 0) return queue.shift()!;
    return new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("event timeout")), timeoutMs);
      waiters.push((envelope) => {
        clearTimeout(timer);
        resolve(envelope);
      });
    });
  };
  return { socket, next, closed };
}

async function startIsolatedBackend(): Promise<BackendHandle> {
  const root = tempRoot("orbit-backend-integration-");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.HOME = root;
  const mock = await startMockLlm();
  mocks.push(mock);
  // Seed isolated settings and a configured API provider before the backend starts.
  const db = OrbitDb.open(path.join(dataDir, "orbit.db"));
  const settings = db.loadSettings();
  db.upsertCustomProvider({
    id: "mock",
    name: "Mock Provider",
    source: "custom",
    agentType: "codex",
    baseUrl: mock.baseUrl,
    credentialRef: null,
    hasCredential: false,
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
    updatedAt: 1,
    apiFormat: "openai-responses",
    authMode: "bearer",
  });
  db.saveSettings({
    ...settings,
    defaultModel: "mock-model",
    defaultProviderId: "mock",
    staticServer: { ...settings.staticServer, enabled: false },
    kernel: { ...(settings.kernel ?? {}), progressUpdates: false },
  });
  db.close();
  const handle = await startBackend({
    port: 0,
    token: "integration-token",
    allowedOrigins: ["http://127.0.0.1:1420"],
    dataDir,
    testApi: true,
    desktopSidecar: false,
    fallbackCredentials: false,
  });
  handles.push(handle);
  return handle;
}

describe("TypeScript backend process contract", () => {
  it("returns a legacy task report to its original WeChat sender after binding migration", async () => {
    const handle = await startIsolatedBackend();
    const state = handle.state;
    const gateway = state.botGateway as BotGateway;
    const channel = ensureDefaultWechatChannel(state.db);
    state.db.upsertBotChannel({ ...channel, enabled: true, credentialRef: "test", allowedPeers: ["peer"] });
    vi.spyOn(state.credentials, "getSecret").mockReturnValue("token");
    const sent = vi.spyOn(gateway.client, "sendTextMessage").mockResolvedValue(undefined);
    const workspace = state.db.addWorkspace("Legacy", tempRoot("orbit-legacy-project-"));
    const parent = state.db.createSession(workspace.id, "old parent", "codex", null, null, null);
    const worker = state.db.createSession(workspace.id, "old worker", "codex", null, null, null);
    state.db.markBotTaskSession(worker.id, parent.id);
    state.db.upsertBotBinding(channel.id, "peer", workspace.id, parent.id, "ctx");
    const bot = state.db.ensurePeerBotSession(channel.id, "peer", null, null, null);
    state.db.insertTask({ id: "legacy-task", sessionId: worker.id, nativeTurnId: null, runtimeId: null, providerId: null, configVersion: null, status: "completed", errorMessage: null, startedAt: 1, completedAt: 2 });
    state.db.appendMessage(worker.id, "legacy-task", null, "assistant", "text", { text: "old result" });
    gateway.reportWakeup.notify();
    await vi.waitFor(() => expect(sent).toHaveBeenCalled(), { timeout: 10_000, interval: 50 });
    expect(sent.mock.calls[0][2]).toBe("peer");
    expect(state.db.getBotBinding(channel.id, "peer")?.sessionId).toBe(bot.id);
  });
  it("delegates to the explicit project and returns the result to the Bot session", async () => {
    const handle = await startIsolatedBackend();
    const project = await rpc<{ id: string }>(handle, "workspace_add", { rootPath: tempRoot("orbit-task-project-"), name: "Target" });
    const bot = await rpc<{ id: string }>(handle, "session_create", { workspaceId: "__bot__" });
    const scope = { sessionId: bot.id, providerId: "mock", model: "mock-model", bot: null, botCoordinator: true, taskSession: false, reportOnly: false, attachments: [] };
    await expect(executeTool(handle.state, scope, "orbit_delegate_task", { title: "task", prompt: "[REPLY]done" })).rejects.toThrow("workspaceId");
    const result = await executeTool(handle.state, scope, "orbit_delegate_task", { workspaceId: project.id, title: "task", prompt: "[REPLY]done" }) as { session: { id: string; workspaceId: string } };
    expect(result.session.workspaceId).toBe(project.id);
    expect(handle.state.db.botTaskParent(result.session.id)).toBe(bot.id);
    await vi.waitFor(() => {
      expect(handle.state.db.listMessages(bot.id, null, 100).some((item) => item.role === "user" && Boolean((item.content as Record<string, unknown>)?.orbitTaskReportId))).toBe(true);
    }, { timeout: 10_000, interval: 50 });
  });
  it("routes a WeChat message to a persistent Bot session without projects", async () => {
    const handle = await startIsolatedBackend();
    const state = handle.state;
    const gateway = state.botGateway as BotGateway;
    const channel = ensureDefaultWechatChannel(state.db);
    state.db.upsertBotChannel({ ...channel, enabled: true, credentialRef: "test", allowedPeers: ["peer"] });
    vi.spyOn(state.credentials, "getSecret").mockReturnValue("token");
    vi.spyOn(gateway.client, "sendTextMessage").mockResolvedValue(undefined);
    const events = await openEvents(handle);
    const message = { channelId: channel.id, peerId: "peer", externalMsgId: "message-1", text: "[REPLY]wechat hello", contextToken: "ctx", createdAt: 1 };
    await handleInboundMessage(state, message);
    const binding = state.db.getBotBinding(channel.id, "peer")!;
    expect(state.db.getSession(binding.sessionId)).toMatchObject({ ownerKind: "bot", workspaceId: null });
    for (;;) {
      const event = await events.next(10_000);
      if (event.event === "task:status_changed" && (event.payload as { sessionId?: string; status?: string }).sessionId === binding.sessionId && (event.payload as { status?: string }).status === "completed") break;
    }
    await handleInboundMessage(state, message);
    expect(state.db.listPeerBotSessions(channel.id, "peer")).toHaveLength(1);
    expect(state.db.listMessages(binding.sessionId, null, 100).filter((item) => item.role === "user")).toHaveLength(1);
    events.socket.close();
  });
  it("runs a Bot session with no registered projects in its own data directory", async () => {
    const handle = await startIsolatedBackend();
    const events = await openEvents(handle);
    const bot = await rpc<{ id: string; workspaceId: string | null }>(handle, "session_create", { workspaceId: "__bot__" });
    expect(bot.workspaceId).toBeNull();
    expect(await rpc<unknown[]>(handle, "workspace_list")).toHaveLength(0);
    const turn = await rpc<{ taskId: string }>(handle, "agent_send_turn", { input: { sessionId: bot.id, prompt: "[REPLY]hello bot" } });
    for (;;) {
      const event = await events.next(10_000);
      if (event.event === "task:status_changed" && (event.payload as { taskId?: string; status?: string }).taskId === turn.taskId && (event.payload as { status?: string }).status === "completed") break;
    }
    expect(fs.statSync(path.join(handle.dataDir, "bot-workspace")).isDirectory()).toBe(true);
    fs.writeFileSync(path.join(handle.dataDir, "bot-workspace", "report.txt"), "report");
    const artifacts = await rpc<{ entries: Array<{ name: string }> }>(handle, "bot_workspace_artifacts");
    expect(artifacts.entries.map((entry) => entry.name)).toContain("report.txt");
    expect(await rpc<unknown[]>(handle, "session_get_messages", { sessionId: bot.id })).not.toHaveLength(0);
    events.socket.close();
  });
  it("preserves authorization, CORS, JSON errors and body limits", async () => {
    const handle = await startIsolatedBackend();
    const origin = "http://127.0.0.1:1420";
    const headers = { Authorization: `Bearer ${handle.token}`, Origin: origin };
    const request = (body: string, extraHeaders = headers) => fetch(`${handle.url}/rpc`, {
      method: "POST", headers: extraHeaders, body,
    });
    const unauthorized = await request("{", { ...headers, Authorization: "Bearer wrong" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("access-control-allow-origin")).toBe(origin);
    const forbidden = await request("{", { ...headers, Origin: "http://evil.example" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await fetch(`${handle.url}/rpc`, { method: "OPTIONS", headers: { Origin: origin } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
    const malformed = await request("{");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ ok: false, error: expect.stringContaining("请求体无法解析") });
    // Send oversized Content-Length without streaming the body: Fastify rejects
    // it immediately and closes the connection before reading the payload.
    const tooLarge = await new Promise<{ status: number; origin: string | undefined; body: unknown }>((resolve, reject) => {
      const oversized = http.request(`${handle.url}/rpc`, {
        method: "POST",
        headers: { ...headers, "Content-Length": 2 * 1024 * 1024 + 1 },
      }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { body += chunk; });
        response.on("end", () => resolve({
          status: response.statusCode!,
          origin: response.headers["access-control-allow-origin"] as string | undefined,
          body: JSON.parse(body),
        }));
      });
      oversized.on("error", reject);
      oversized.end();
    });
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body).toEqual({ ok: false, error: "请求体过大" });
    expect(tooLarge.origin).toBe(origin);
    // JSON sent as text/plain was accepted before the framework migration.
    const valid = await request(JSON.stringify({ cmd: "workspace_list" }));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ ok: true });
    const unknown = await fetch(`${handle.url}/missing`, { headers });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ ok: false, error: "Not Found" });
  });

  it("closes authenticated and pending WebSocket connections on shutdown", async () => {
    const handle = await startIsolatedBackend();
    const events = await openEvents(handle);
    const pending = new WebSocket(`${handle.url.replace(/^http/, "ws")}/events`);
    await new Promise<void>((resolve, reject) => {
      pending.once("open", resolve);
      pending.once("error", reject);
    });
    const closed = new Promise<number>((resolve) => pending.once("close", resolve));
    await handle.shutdown();
    expect((await events.closed).code).toBe(1001);
    expect(await closed).toBe(1001);
  });

  it("serves RPC, WebSocket events, test helpers and persists turns", async () => {
    const handle = await startIsolatedBackend();
    const events = await openEvents(handle);
    let ready = await events.next();
    while (ready.event !== "stream:ready") ready = await events.next();
    expect(ready.event).toBe("stream:ready");

    const root = tempRoot("orbit-backend-workspace-");
    const workspace = await rpc<{ id: string }>(handle, "workspace_add", {
      rootPath: root,
      name: "Integration",
    });
    const session = await rpc<{ id: string; title: string }>(
      handle,
      "session_create",
      { workspaceId: workspace.id, title: "集成会话", providerId: null },
    );
    const command = await rpc<{ taskId: string }>(handle, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]integration reply" },
    });
    const completed = await (async () => {
      for (;;) {
        const envelope = await events.next(10_000);
        if (
          envelope.event === "task:status_changed" &&
          (envelope.payload as { status?: string }).status === "completed"
        ) {
          return envelope;
        }
      }
    })();
    expect((completed.payload as { taskId: string }).taskId).toBe(command.taskId);

    const messages = await rpc<Array<{ role: string; content: { text?: string } }>>(
      handle,
      "session_get_messages",
      { sessionId: session.id },
    );
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1].content.text).toBe("integration reply");

    const calls = await fetch(`${handle.url}/test/commands`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    }).then((response) => response.json());
    expect(calls).toContainEqual(
      expect.objectContaining({ cmd: "agent_send_turn" }),
    );

    const unknown = (await fetch(`${handle.url}/rpc`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${handle.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cmd: "not_a_command", args: {} }),
    }).then((response) => response.json())) as {
      ok: boolean;
      error?: string;
    };
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("未知命令");

    const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request(
        {
          hostname: "127.0.0.1",
          port: handle.port,
          path: "/rpc",
          method: "POST",
          headers: {
            Authorization: `Bearer ${handle.token}`,
            "Content-Type": "application/json",
            Host: "evil.example:80",
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify({ cmd: "workspace_list", args: {} }));
    });
    expect(badHostStatus).toBe(403);

    const unauthorized = await openEvents(handle, "wrong-token");
    expect((await unauthorized.closed).code).toBe(1008);

    events.socket.close();
    await handle.shutdown();
    handles.splice(handles.indexOf(handle), 1);
  });

  it("keeps the data lock exclusive and reopens existing history", async () => {
    const handle = await startIsolatedBackend();
    const root = tempRoot("orbit-backend-restart-workspace-");
    const workspace = await rpc<{ id: string }>(handle, "workspace_add", {
      rootPath: root,
      name: "Restart",
    });
    const session = await rpc<{ id: string }>(handle, "session_create", {
      workspaceId: workspace.id,
      title: "重启前会话",
      providerId: null,
    });
    const turn = await rpc<{ taskId: string }>(handle, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]before restart" },
    });
    await expect
      .poll(() => handle.state.db.getTask(turn.taskId)?.status, { timeout: 5_000 })
      .toBe("completed");
    await expect(
      startBackend({
        port: 0,
        token: "second",
        allowedOrigins: [],
        dataDir: handle.dataDir,
        testApi: false,
        desktopSidecar: false,
        fallbackCredentials: false,
      }),
    ).rejects.toThrow("已被另一个 Orbit 后端使用");

    await handle.shutdown();
    handles.splice(handles.indexOf(handle), 1);

    const reopened = await startBackend({
      port: 0,
      token: "reopened",
      allowedOrigins: [],
      dataDir: handle.dataDir,
      testApi: false,
      desktopSidecar: false,
      fallbackCredentials: false,
    });
    handles.push(reopened);
    const sessions = await rpc<Array<{ id: string; title: string }>>(
      reopened,
      "session_list",
      { workspaceId: workspace.id },
    );
    expect(sessions.find((item) => item.id === session.id)?.title).toBe(
      "重启前会话",
    );
    const messages = await rpc<Array<{ content: { text?: string } }>>(
      reopened,
      "session_get_messages",
      { sessionId: session.id },
    );
    expect(messages.some((message) => message.content.text === "before restart")).toBe(
      true,
    );
    await reopened.shutdown();
    handles.splice(handles.indexOf(reopened), 1);
  });
});
