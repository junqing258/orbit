import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { executeTool, startTransport, type SessionToolServer, type ToolScope } from "./tools-server";
import { OrbitDb } from "../storage/db";
import type { AppState } from "../state";

const servers: SessionToolServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.shutdown();
});

async function setup() {
  const execute = vi.fn().mockResolvedValue({ success: true });
  const scopes = new Map<string, ToolScope>();
  const server = await startTransport(scopes, execute);
  servers.push(server);
  // Session tools are configured after the HTTP listener starts.
  server.scopes.set("session-token", {
    sessionId: "session", providerId: "provider", model: null, bot: null,
    botCoordinator: false, taskSession: false, reportOnly: false, attachments: [],
  });
  return { server, execute, scopes, url: `${server.address}/session-token` };
}

describe("Fastify MCP transport", () => {
  it("shares live scopes and preserves initialization, notifications and JSON-RPC errors", async () => {
    const { server, scopes, url } = await setup();
    expect(server.scopes).toBe(scopes);
    const post = (body: unknown) => fetch(url, { method: "POST", body: JSON.stringify(body) });
    const initialized = await post({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    expect(await initialized.json()).toEqual({
      jsonrpc: "2.0", id: 1, result: {
        protocolVersion: "2025-03-26", capabilities: { tools: {} },
        serverInfo: { name: "orbit_sessions", version: "0.0.1" },
      },
    });
    expect((await post({ method: "notifications/initialized" })).status).toBe(202);
    expect(await (await post({ id: 2, method: "unknown" })).json()).toEqual({
      jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" },
    });
    scopes.delete("session-token");
    expect((await post({ id: 3, method: "ping" })).status).toBe(404);
  });

  it("checks origin, method and scope before parsing untrusted bodies", async () => {
    const { server, url } = await setup();
    expect((await fetch(url, { method: "POST", headers: { Origin: "http://evil.example" }, body: "{" })).status).toBe(403);
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(`${server.address}/unknown`, { method: "POST", body: "{" })).status).toBe(404);
    expect((await fetch(url, { method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(url, { method: "POST", body: "[]" })).status).toBe(400);
  });

  it("rejects bodies over 1 MiB without executing a tool", async () => {
    const { url, execute } = await setup();
    const response = await fetch(url, { method: "POST", body: "x".repeat(1024 * 1024 + 1) });
    expect(response.status).toBe(413);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("Bot project session isolation", () => {
  it("reads multiple projects independently and reports a missing project directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-cross-project-"));
    const db = OrbitDb.openInMemory();
    try {
      const firstRoot = path.join(root, "first"); const secondRoot = path.join(root, "second");
      fs.mkdirSync(firstRoot); fs.mkdirSync(secondRoot);
      fs.writeFileSync(path.join(firstRoot, "build.txt"), "first config");
      fs.writeFileSync(path.join(secondRoot, "build.txt"), "second config");
      const first = db.addWorkspace("First", firstRoot); const second = db.addWorkspace("Second", secondRoot);
      const bot = db.createBotSession("Bot", null, null, null);
      const state = { db } as AppState;
      const scope: ToolScope = { sessionId: bot.id, providerId: "default", model: null, bot: null, botCoordinator: true, taskSession: false, reportOnly: false, attachments: [] };
      expect(await executeTool(state, scope, "orbit_project_read_file", { workspaceId: first.id, path: "build.txt" })).toMatchObject({ workspace: "First", path: "build.txt", result: { content: "first config" } });
      expect(await executeTool(state, scope, "orbit_project_read_file", { workspaceId: second.id, path: "build.txt" })).toMatchObject({ workspace: "Second", result: { content: "second config" } });
      fs.rmSync(firstRoot, { recursive: true });
      await expect(executeTool(state, scope, "orbit_project_read_file", { workspaceId: first.id, path: "build.txt" })).rejects.toThrow();
      expect(await executeTool(state, scope, "orbit_project_read_file", { workspaceId: second.id, path: "build.txt" })).toMatchObject({ workspace: "Second" });
    } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("rejects direct modification of project sessions and requires task delegation", async () => {
    const db = OrbitDb.openInMemory();
    try {
      const bot = db.createBotSession("Bot", null, null, null);
      const project = db.addWorkspace("Project", "/tmp/orbit-tool-test");
      const session = db.createSession(project.id, "Project", "codex", null, null, null);
      const state = { db } as AppState;
      const scope: ToolScope = { sessionId: bot.id, providerId: "default", model: null, bot: null, botCoordinator: true, taskSession: false, reportOnly: false, attachments: [] };
      await expect(executeTool(state, scope, "orbit_rename_session", { sessionId: session.id, title: "changed" })).rejects.toThrow("项目任务流程");
      await expect(executeTool(state, scope, "orbit_send_message", { sessionId: session.id, prompt: "change" })).rejects.toThrow("项目任务流程");
      await expect(executeTool(state, scope, "orbit_create_session", { workspaceId: project.id })).rejects.toThrow("任务派发");
      expect(db.getSession(session.id)?.title).toBe("Project");
    } finally { db.close(); }
  });
});
