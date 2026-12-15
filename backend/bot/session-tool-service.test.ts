import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppState, NoopEventSink } from "../state";
import { OrbitDb } from "../storage/db";
import { BotGateway } from "./gateway";
import {
  drainMessages,
  executeTool,
  sendOrQueue,
  SessionToolService,
} from "./session-tool-service";
import type { ToolScope } from "./tool-types";

const roots: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function setup() {
  const db = OrbitDb.openInMemory();
  const state = AppState.initializeWithDb(new NoopEventSink(), db, tempDir("orbit-tools-home-"));
  const gateway = new BotGateway();
  state.botGateway = gateway;
  return { state, db, gateway };
}

function scope(overrides: Partial<ToolScope> & { sessionId: string }): ToolScope {
  return {
    providerId: "default",
    model: null,
    bot: null,
    botCoordinator: false,
    taskSession: false,
    reportOnly: false,
    attachments: [],
    ...overrides,
  };
}

describe("SessionToolService", () => {
  it("reuses scope tokens only when the role is unchanged and clears state on delete", () => {
    const service = new SessionToolService();
    const base = scope({
      sessionId: "s1",
      botCoordinator: true,
      bot: { channelId: "c", peerId: "p" },
    });
    const token1 = service.configureScope("s1", base);
    const token2 = service.configureScope("s1", { ...base, model: "other" });
    expect(token2).toBe(token1);
    expect(service.findScopeBySession("s1")?.model).toBe("other");
    const token3 = service.configureScope("s1", { ...base, taskSession: true });
    expect(token3).not.toBe(token1);
    expect(service.scopes.has(token1)).toBe(false);
    service.scheduleDeletion("s1", "task-1");
    service.queueMessage("s1", { source: base, input: { sessionId: "s1", prompt: "x", attachments: [] } });
    expect(service.deletionPending("s1")).toBe(true);
    expect(service.messages.get("s1")).toHaveLength(1);
    service.clearSessionState("s1");
    expect(service.deletionPending("s1")).toBe(false);
    expect(service.messages.get("s1")).toBeUndefined();
    expect(service.findScopeBySession("s1")).toBeNull();
  });

  it("only lets trusted coordinators approve other authorized sessions, never themselves", async () => {
    const { state, db } = setup();
    const bot = db.createBotSession("Bot", null, null, null);
    const workspace = db.addWorkspace("P", tempDir("orbit-tools-ws-"));
    const task = db.createSession(workspace.id, "Task", "codex", null, null, null);
    db.markBotTaskSession(task.id, bot.id);
    const coordinator = scope({ sessionId: bot.id, botCoordinator: true });
    const normal = scope({ sessionId: bot.id });
    await expect(
      executeTool(state, coordinator, "orbit_approve", { sessionId: bot.id }),
    ).rejects.toThrow("不能批准当前会话自己");
    const otherBot = db.createBotSession("OtherBot", null, null, null);
    await expect(
      executeTool(state, normal, "orbit_approve", { sessionId: otherBot.id }),
    ).rejects.toThrow("可信协调者");
    await expect(
      executeTool(state, coordinator, "orbit_approve", { sessionId: otherBot.id }),
    ).rejects.toThrow("授权范围");
    state.pendingApprovalsBySession.set(task.id, [
      {
        approvalId: "a1",
        runtimeId: "rt-1",
        sessionId: task.id,
        taskId: "t1",
        kind: "commandExecution",
        summary: "cmd",
        detail: {},
      },
    ]);
    vi.spyOn(state.codexAdapter, "respondApproval").mockResolvedValue(true);
    const approval = await executeTool(state, coordinator, "orbit_approve", {
      sessionId: task.id,
    });
    expect(approval).toEqual({ sessionId: task.id, decision: "accept" });
    expect(state.pendingApprovalsBySession.get(task.id)).toBeUndefined();
    db.close();
  });

  it("queues messages while the session is active and drains them after completion", async () => {
    const { state, db, gateway } = setup();
    const bot = db.createBotSession("Bot", null, null, null);
    // Fake an active task on an unrelated session; queueing is pure state.
    const target = db.createBotSession("Target", null, null, null);
    const source = scope({
      sessionId: bot.id,
      botCoordinator: true,
      bot: { channelId: "c", peerId: "p" },
    });
    state.activeTasksBySession.set(target.id, {
      taskId: "task-1",
      runtimeId: "rt-1",
      nativeTurnId: "task-1",
    });
    const queued = await sendOrQueue(state, {
      source,
      input: { sessionId: target.id, prompt: "queued", attachments: [] },
    });
    expect(queued).toEqual({ sessionId: target.id, queued: true });
    expect(gateway.toolService.messages.get(target.id)).toHaveLength(1);
    state.activeTasksBySession.delete(target.id);
    gateway.queuedPrompts.set(target.id, [{ channelId: "c", peerId: "p", prompt: "user" }]);
    await drainMessages(state, target.id, "completed");
    // With a user queue pending, the tool queue is left untouched.
    expect(gateway.toolService.messages.get(target.id)).toHaveLength(1);
    gateway.queuedPrompts.delete(target.id);
    db.close();
  });
});
