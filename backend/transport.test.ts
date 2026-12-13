import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startBackend, type BackendHandle } from "./transport";
import { OrbitDb } from "./storage/db";

const MOCK = path.join(process.cwd(), "testkit", "mock-codex.mjs");
const roots: string[] = [];
const handles: BackendHandle[] = [];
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
  process.env.CODEX_HOME = path.join(root, ".codex");
  // Seed isolated settings before the backend starts its background services.
  const db = OrbitDb.open(path.join(dataDir, "orbit.db"));
  const settings = db.loadSettings();
  db.saveSettings({
    ...settings,
    codexPath: MOCK,
    defaultModel: "gpt-5.3-codex",
    defaultProviderId: null,
    staticServer: { ...settings.staticServer, enabled: false },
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
    await rpc(handle, "agent_send_turn", {
      input: { sessionId: session.id, prompt: "[REPLY]before restart" },
    });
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
