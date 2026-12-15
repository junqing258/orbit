import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";

import { startBackend, type BackendHandle } from "../transport";
import { OrbitDb } from "../storage/db";
import { startMockLlm, type MockLlmServer } from "../../testkit/mock-llm-server";

const roots: string[] = [];
const handles: BackendHandle[] = [];
const servers: MockLlmServer[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.shutdown().catch(() => undefined);
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

async function startKernelBackend() {
  const root = tempDir("orbit-kernel-backend-");
  const dataDir = path.join(root, "data");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const mock = await startMockLlm();
  servers.push(mock);
  const db = OrbitDb.open(path.join(dataDir, "orbit.db"));
  const settings = db.loadSettings();
  db.saveSettings({
    ...settings,
    codexPath: "/definitely/missing/codex",
    defaultEngine: "orbit",
    defaultProviderId: "mock",
    defaultModel: "mock-model",
    staticServer: { ...settings.staticServer, enabled: false },
    kernel: { ...(settings.kernel ?? {}), progressUpdates: false },
  });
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
        displayName: "Mock",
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
  db.close();
  const handle = await startBackend({
    port: 0,
    token: "kernel-token",
    allowedOrigins: ["http://127.0.0.1:1420"],
    dataDir,
    testApi: true,
    desktopSidecar: false,
    fallbackCredentials: false,
  });
  handles.push(handle);
  return { handle, mock, workspaceDir };
}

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
  const body = (await response.json()) as { ok: boolean; data?: T; error?: string };
  if (!body.ok) throw new Error(body.error ?? `RPC ${cmd} failed`);
  return body.data as T;
}

async function openEvents(handle: BackendHandle) {
  const socket = new WebSocket(`${handle.url.replace(/^http/, "ws")}/events`);
  const events: Array<{ event: string; payload: unknown }> = [];
  socket.on("message", (data) => {
    const envelope = JSON.parse(data.toString()) as { event: string; payload: unknown };
    events.push(envelope);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ token: handle.token }));
  return {
    socket,
    events,
    async waitFor(predicate: (event: { event: string; payload: unknown }) => boolean, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = events.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error("event wait timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

describe("independent kernel through the HTTP backend", () => {
  it("serves a full Orbit engine turn without any codex CLI", async () => {
    const { handle, mock, workspaceDir } = await startKernelBackend();
    const caps = await rpc<{ engine: string; supported: boolean }>(
      handle,
      "kernel_capabilities",
    );
    expect(caps.engine).toBe("orbit");
    if (process.platform === "darwin") expect(caps.supported).toBe(true);
    const workspace = await rpc<{ id: string }>(handle, "workspace_add", {
      rootPath: workspaceDir,
      name: "Kernel",
    });
    const session = await rpc<{ id: string; engine: string }>(
      handle,
      "session_create",
      { workspaceId: workspace.id, providerId: "mock", model: "mock-model" },
    );
    expect(session.engine).toBe("orbit");
    const events = await openEvents(handle);
    const sent = await rpc<{ taskId: string; runtimeId: string }>(
      handle,
      "agent_send_turn",
      {
        input: {
          sessionId: session.id,
          prompt: "[REPLY]hello from rpc",
          providerId: "mock",
          model: "mock-model",
        },
      },
    );
    const terminal = await events.waitFor(
      (event) =>
        event.event === "task:status_changed" &&
        (event.payload as { taskId?: string; status?: string }).taskId === sent.taskId &&
        (event.payload as { status?: string }).status === "completed",
    );
    expect(terminal).toBeTruthy();
    const items = await rpc<Array<{ msgType: string; role: string; content: Record<string, unknown> }>>(
      handle,
      "session_get_messages",
      { sessionId: session.id, limit: 500 },
    );
    const assistant = items.find(
      (item) => item.role === "assistant" && item.msgType === "agentMessage",
    );
    expect(assistant?.content.text).toBe("hello from rpc");
    expect(assistant?.content.phase).toBe("final_answer");
    expect(mock.requests).toHaveLength(1);
    expect(events.events.some((event) => event.event === "agent:token_usage_updated")).toBe(true);
    const routes = await rpc<Array<{ configSource: string; modelProvider: string; endpoint: string }>>(
      handle,
      "request_route_list",
      { sessionId: session.id },
    );
    expect(routes[0]).toMatchObject({
      configSource: "kernel_config",
      modelProvider: "openai-responses",
    });
    expect(routes[0].endpoint).toContain("/responses");
    const runtimes = await rpc<Array<{ id: string; engine: string; processId: number | null }>>(
      handle,
      "runtime_list",
    );
    expect(runtimes).toContainEqual(
      expect.objectContaining({
        id: sent.runtimeId,
        engine: "orbit",
        processId: null,
      }),
    );
    await rpc(handle, "runtime_stop", { runtimeId: sent.runtimeId });
    expect(await rpc<unknown[]>(handle, "runtime_list")).toEqual([]);
    events.socket.close();
  });
});
