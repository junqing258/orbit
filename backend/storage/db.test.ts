import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { OrbitDb } from "./db";
import type { Task } from "../types";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function task(overrides: Partial<Task> & { id: string; sessionId: string }): Task {
  return {
    nativeTurnId: null,
    runtimeId: null,
    providerId: null,
    configVersion: null,
    status: "completed",
    errorMessage: null,
    startedAt: 1,
    completedAt: 2,
    ...overrides,
  };
}

describe("OrbitDb", () => {
  it("forks history up to a turn and can be forked again", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit");
    const source = db.createSession(
      workspace.id,
      "原会话",
      "codex",
      "provider",
      "model",
      "high",
    );
    for (let index = 1; index <= 2; index += 1) {
      const taskId = `task-${index}`;
      db.insertTask(
        task({
          id: taskId,
          sessionId: source.id,
          nativeTurnId: `turn-${index}`,
          startedAt: index,
          completedAt: index + 1,
        }),
      );
      for (const role of ["user", "assistant"]) {
        db.appendMessage(
          source.id,
          taskId,
          `${role}-${index}`,
          role,
          "text",
          { text: `${role}-${index}` },
        );
      }
    }
    const point = db.messageForkPoint(source.id, "assistant-1");
    expect(point).toEqual({ turnId: "turn-1", endSeq: 2 });
    const fork = db.forkSessionHistory(source, "native-fork", point.endSeq);
    expect(fork.model).toBe(source.model);
    expect(fork.providerId).toBe(source.providerId);
    expect(fork.reasoningEffort).toBe(source.reasoningEffort);
    const messages = db.listMessages(fork.id, null, 20);
    expect(messages).toHaveLength(2);
    expect((messages[1].content as { text: string }).text).toBe("assistant-1");
    expect(db.messageForkPoint(fork.id, messages[1].id)).toEqual(point);
    expect(db.listMessages(source.id, null, 20)).toHaveLength(4);
    expect(() => db.messageForkPoint(fork.id, "assistant-2")).toThrow();
    db.deleteSession(source.id);
    expect(db.messageForkPoint(fork.id, "assistant-1").turnId).toBe("turn-1");
  });

  it("performs workspace, session and message CRUD", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit");
    expect(db.listWorkspaces()).toHaveLength(1);
    const session = db.createSession(workspace.id, "First Chat", "codex", null, null, null);
    expect(db.listSessions(workspace.id, false)).toHaveLength(1);
    const first = db.appendMessage(session.id, null, null, "user", "text", {
      text: "hello",
    });
    const second = db.appendMessage(session.id, null, null, "assistant", "text", {
      text: "hi there",
    });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    const page = db.listMessages(session.id, 1, 50);
    expect(page).toHaveLength(1);
    expect(page[0].id).toBe(second.id);
  });

  it("waits for the parent and deduplicates report markers across restarts", () => {
    const directory = tempDir("orbit-report-");
    const dbPath = path.join(directory, "report.db");
    let db = OrbitDb.open(dbPath);
    const workspace = db.addWorkspace("reports", "/tmp/reports");
    const parent = db.createSession(workspace.id, "main", "codex", null, null, null);
    const child = db.createSession(workspace.id, "worker", "codex", null, null, null);
    db.markBotTaskSession(child.id, parent.id);
    const statuses: Array<["completed" | "failed" | "interrupted" | "running", Task["status"]]> = [
      ["completed", "completed"],
      ["failed", "failed"],
      ["interrupted", "interrupted"],
      ["running", "running"],
    ];
    for (const [id, status] of statuses) {
      db.insertTask(
        task({
          id,
          sessionId: child.id,
          status,
          errorMessage: status === "failed" ? "test failure" : null,
          completedAt: status === "running" ? null : 2,
        }),
      );
    }
    db.insertTask(task({ id: "main-task", sessionId: parent.id }));
    for (let index = 0; index < 410; index += 1) {
      db.appendMessage(child.id, null, null, "user", "text", {
        text: "older history",
      });
    }
    db.appendMessage(child.id, "completed", null, "assistant", "text", {
      text: "latest verified result",
    });
    expect(
      (db.taskReportMessages(child.id, "completed")[0].content as { text: string }).text,
    ).toBe("latest verified result");
    expect(db.pendingBotTaskResults(20)).toHaveLength(3);
    db.updateSessionStatus(parent.id, "running");
    expect(db.pendingBotTaskResults(20)).toHaveLength(0);
    db.updateSessionStatus(parent.id, "idle");
    db.appendMessage(parent.id, null, null, "user", "text", {
      text: "automatic report",
      orbitTaskReportId: "completed",
    });
    db.close();
    db = OrbitDb.open(dbPath);
    const remaining = db.pendingBotTaskResults(20);
    expect(remaining).toHaveLength(2);
    expect(remaining.every((result) => result.taskId !== "completed")).toBe(true);
    db.archiveSession(parent.id, true);
    expect(db.pendingBotTaskResults(20)).toHaveLength(0);
    db.archiveSession(parent.id, false);
    expect(db.pendingBotTaskResults(20)).toHaveLength(2);
    db.deleteSession(parent.id);
    expect(db.pendingBotTaskResults(20)).toHaveLength(0);
    db.close();
  });

  it("keeps task-session roles after reopen and blocks recursive delegation", () => {
    const directory = tempDir("orbit-task-role-");
    const dbPath = path.join(directory, "state.db");
    let db = OrbitDb.open(dbPath);
    const workspace = db.addWorkspace("tasks", "/tmp/tasks");
    const parent = db.createSession(workspace.id, "main", "codex", null, null, null);
    const worker = db.createSession(workspace.id, "worker", "codex", null, null, null);
    db.markBotTaskSession(worker.id, parent.id);
    db.close();
    db = OrbitDb.open(dbPath);
    expect(db.isBotTaskSession(worker.id)).toBe(true);
    expect(db.isBotTaskSession(parent.id)).toBe(false);
    const nested = db.createSession(workspace.id, "nested", "codex", null, null, null);
    expect(() => db.markBotTaskSession(nested.id, worker.id)).toThrow();
    expect(db.isBotTaskSession(nested.id)).toBe(false);
    db.deleteSession(parent.id);
    expect(db.isBotTaskSession(worker.id)).toBe(true);
    db.deleteSession(worker.id);
    expect(db.isBotTaskSession(worker.id)).toBe(false);
    db.close();
  });

  it("isolates model selection and restores defaults", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/models");
    const first = db.createSession(workspace.id, "first", "codex", null, null, null);
    const second = db.createSession(
      workspace.id,
      "second",
      "codex",
      null,
      "original",
      null,
    );
    db.setSessionModel(first.id, "chosen");
    expect(db.getSession(first.id)?.model).toBe("chosen");
    expect(db.getSession(second.id)?.model).toBe("original");
    db.setSessionModel(first.id, null);
    expect(db.getSession(first.id)?.model).toBeNull();
    expect(() => db.setSessionModel("missing", "model")).toThrow();
  });

  it("preserves other history when archiving and deleting sessions", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/session-actions");
    const session = db.createSession(workspace.id, "待整理", "codex", null, null, null);
    const other = db.createSession(workspace.id, "保留", "codex", null, null, null);
    db.insertTask(
      task({
        id: "task-delete",
        sessionId: session.id,
        startedAt: 1,
        completedAt: 2,
      }),
    );
    db.appendMessage(session.id, "task-delete", null, "user", "text", {
      text: "hello",
    });
    db.appendMessage(other.id, null, null, "user", "text", { text: "keep" });
    expect(() => db.renameSession(session.id, "   ")).toThrow();
    db.renameSession(session.id, " 新标题 ");
    expect(db.getSession(session.id)?.title).toBe("新标题");
    db.archiveSession(session.id, true);
    expect(db.listSessions(workspace.id, false)).toHaveLength(1);
    expect(db.listSessions(workspace.id, true)).toHaveLength(2);
    expect(db.listMessages(session.id, null, 50)).toHaveLength(1);
    db.archiveSession(session.id, false);
    expect(db.listSessions(workspace.id, false)).toHaveLength(2);
    db.deleteSession(session.id);
    expect(db.getSession(session.id)).toBeNull();
    expect(db.listMessages(session.id, null, 50)).toHaveLength(0);
    expect(db.listMessages(other.id, null, 50)).toHaveLength(1);
  });

  it("refuses to archive or delete active sessions", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/active-session-actions");
    const session = db.createSession(workspace.id, "执行中", "codex", null, null, null);
    for (const status of ["running", "waiting_approval"] as const) {
      db.updateSessionStatus(session.id, status);
      expect(() => db.archiveSession(session.id, true)).toThrow();
      expect(() => db.deleteSession(session.id)).toThrow();
    }
    expect(db.getSession(session.id)).not.toBeNull();
    db.updateSessionStatus(session.id, "idle");
    db.insertTask(
      task({
        id: "still-running",
        sessionId: session.id,
        status: "running",
        completedAt: null,
      }),
    );
    expect(() => db.archiveSession(session.id, true)).toThrow();
    expect(() => db.deleteSession(session.id)).toThrow();
  });

  it("recovers inactive running work without rewriting history or recency", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-recovery");
    const running = db.createSession(workspace.id, "进行中", "codex", null, null, null);
    const waiting = db.createSession(workspace.id, "待审批", "codex", null, null, null);
    const archived = db.createSession(workspace.id, "已归档", "codex", null, null, null);
    db.updateSessionStatus(running.id, "running");
    db.updateSessionStatus(waiting.id, "waiting_approval");
    db.archiveSession(archived.id, true);
    for (const [id, sessionId, status] of [
      ["running-task", running.id, "running"],
      ["waiting-task", waiting.id, "running"],
      ["done-task", running.id, "completed"],
    ] as const) {
      db.insertTask(
        task({
          id,
          sessionId,
          status,
          runtimeId: "old-runtime",
          completedAt: status === "completed" ? 2 : null,
        }),
      );
    }
    const before = db.getSession(running.id)!.updatedAt;
    db.recoverInactiveSessions(running.id);
    expect(db.getSession(running.id)?.status).toBe("idle");
    expect(db.getSession(running.id)?.updatedAt).toBe(before);
    expect(db.getSession(waiting.id)?.status).toBe("waiting_approval");
    db.recoverInactiveSessions(null);
    expect(db.getSession(waiting.id)?.status).toBe("idle");
    expect(db.getSession(archived.id)?.status).toBe("archived");
  });

  it("backfills titles without losing historical recency", () => {
    const db = OrbitDb.open(path.join(tempDir("orbit-title-recency-"), "titles.db"));
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-title-recency");
    const older = db.createSession(workspace.id, "新会话", "codex", null, null, null);
    const newer = db.createSession(workspace.id, "近期项目", "codex", null, null, null);
    db.appendMessage(older.id, null, null, "user", "text", {
      text: "历史审核任务",
    });
    const raw = new DatabaseSync(path.join(
      roots[roots.length - 1],
      "titles.db",
    ));
    try {
      raw.exec("PRAGMA busy_timeout = 5000");
      raw.prepare("UPDATE sessions SET updated_at = 100 WHERE id = ?").run(older.id);
      raw.prepare("UPDATE sessions SET updated_at = 200 WHERE id = ?").run(newer.id);
    } finally {
      raw.close();
    }
    for (let iteration = 0; iteration < 2; iteration += 1) {
      const sessions = db.listSessions(workspace.id, false);
      expect(sessions[0].id).toBe(newer.id);
      expect(sessions[1].title).toBe("历史审核任务");
      expect(sessions[1].updatedAt).toBe(100);
    }
  });

  it("keeps automatic titles and manual overrides after reopening", () => {
    const dbPath = path.join(tempDir("orbit-titles-"), "titles.db");
    let db = OrbitDb.open(dbPath);
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-title-reopen");
    const session = db.createSession(workspace.id, "新会话", "codex", null, null, null);
    db.appendMessage(session.id, null, null, "user", "text", {
      text: "制作西游记大闹天宫短视频",
    });
    db.generateSessionTitle(session.id);
    db.close();
    db = OrbitDb.open(dbPath);
    expect(db.getSession(session.id)?.title).toBe("制作西游记大闹天宫短视频");
    db.renameSession(session.id, "我的视频项目");
    db.close();
    db = OrbitDb.open(dbPath);
    expect(db.updateAutoSessionTitle(session.id, "运行时标题")).toBe(false);
    expect(db.getSession(session.id)?.title).toBe("我的视频项目");
    db.close();
  });

  it("uses the first prompt and native updates while preserving manual names", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-titles");
    const session = db.createSession(workspace.id, "新会话", "codex", null, null, null);
    expect(db.generateSessionTitle(session.id)).toBeNull();
    db.appendMessage(session.id, null, null, "user", "text", {
      text: "\n  审核   docs/ffmpeg-skill整合方案.md\n更多要求",
    });
    expect(db.generateSessionTitle(session.id)).toBe("审核 docs/ffmpeg-skill整合方案.md");
    db.appendMessage(session.id, null, null, "user", "text", { text: "继续修改" });
    expect(db.generateSessionTitle(session.id)).toBeNull();
    expect(db.updateAutoSessionTitle(session.id, "FFmpeg 整合方案审核")).toBe(true);
    expect(db.updateAutoSessionTitle(session.id, "  ")).toBe(false);
    db.renameSession(session.id, "我的审核");
    expect(db.updateAutoSessionTitle(session.id, "新的自动标题")).toBe(false);
    const named = db.createSession(workspace.id, "指定标题", "codex", null, null, null);
    expect(db.updateAutoSessionTitle(named.id, "自动标题")).toBe(false);
  });

  it("handles Unicode titles and post-reopen pagination", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-old-titles");
    const session = db.createSession(workspace.id, "新会话", "codex", null, null, null);
    db.appendMessage(session.id, null, null, "user", "text", {
      text: "中文😀".repeat(30),
    });
    const sessions = db.listSessions(workspace.id, false);
    expect(sessions[0].title).not.toBe("新会话");
    expect([...sessions[0].title].length).toBeLessThanOrEqual(49);
    expect(sessions[0].title.endsWith("…")).toBe(true);
    expect(db.listMessages(session.id, null, 10)).toHaveLength(1);
  });

  it("requires a task row before attaching a message to it", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-fk");
    const session = db.createSession(workspace.id, "FK Test", "codex", null, null, null);
    expect(() =>
      db.appendMessage(session.id, "missing-task", null, "user", "text", {
        text: "fail",
      }),
    ).toThrow();
    db.insertTask(
      task({
        id: "task-1",
        sessionId: session.id,
        runtimeId: "rt-1",
        status: "running",
        completedAt: null,
      }),
    );
    const message = db.appendMessage(session.id, "task-1", null, "user", "text", {
      text: "ok",
    });
    expect(message.taskId).toBe("task-1");
    db.updateTaskNativeTurnId("task-1", "turn-native-1");
    expect(db.getSession(session.id)).not.toBeNull();
  });

  it("upserts native items in place", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-upsert");
    const session = db.createSession(workspace.id, "Upsert Test", "codex", null, null, null);
    const started = db.upsertMessage(session.id, null, "item-1", "assistant", "agentMessage", {
      type: "agentMessage",
      text: "",
    });
    const completed = db.upsertMessage(session.id, null, "item-1", "assistant", "agentMessage", {
      type: "agentMessage",
      text: "done",
    });
    expect(started.id).toBe(completed.id);
    expect(started.seq).toBe(completed.seq);
    const all = db.listMessages(session.id, null, 10);
    expect(all).toHaveLength(1);
    expect((all[0].content as { text: string }).text).toBe("done");
  });

  it("round-trips bot channels, bindings and deduplicated logs", () => {
    const db = OrbitDb.openInMemory();
    const workspace = db.addWorkspace("Orbit", "/tmp/orbit-bot-test");
    const session = db.createSession(workspace.id, "微信会话", "codex", null, null, null);
    db.upsertBotChannel({
      id: "wechat-default",
      channelType: "wechat_ilink",
      name: "微信 Bot",
      enabled: true,
      credentialRef: "orbit:bot:wechat-default:token",
      accountId: "bot@im.bot",
      ownerPeerId: "owner@im.wechat",
      defaultWorkspaceId: workspace.id,
      allowedPeers: ["owner@im.wechat"],
      config: { baseUrl: "https://ilinkai.weixin.qq.com" },
      createdAt: 100,
      updatedAt: 100,
    });
    const loaded = db.getBotChannel("wechat-default")!;
    expect(loaded.accountId).toBe("bot@im.bot");
    expect(loaded.allowedPeers).toEqual(["owner@im.wechat"]);
    const binding = db.upsertBotBinding(
      "wechat-default",
      "owner@im.wechat",
      workspace.id,
      session.id,
      "ctx-1",
    );
    expect(binding.contextToken).toBe("ctx-1");
    expect(db.listBotBindingsForSession(session.id)).toHaveLength(1);
    db.updateBotBindingLastReply("wechat-default", "owner@im.wechat", "完成修改");
    expect(
      db.getBotBinding("wechat-default", "owner@im.wechat")?.lastReplyCache,
    ).toBe("完成修改");
    expect(
      db.recordBotMessageLog(
        "wechat-default",
        "wx-msg-1",
        "inbound",
        "owner@im.wechat",
        session.id,
        null,
        "帮我运行测试",
        "received",
        null,
      ),
    ).toBe(true);
    expect(
      db.recordBotMessageLog(
        "wechat-default",
        "wx-msg-1",
        "inbound",
        "owner@im.wechat",
        session.id,
        null,
        "帮我运行测试",
        "received",
        null,
      ),
    ).toBe(false);
    expect(db.listBotMessageLogs("wechat-default", 20)).toHaveLength(1);
  });
});
