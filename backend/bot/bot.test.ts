import { describe, expect, it } from "vitest";

import { parseBotCommand, helpText } from "./commands";
import {
  extractTaskReplyText,
  formatApprovalPrompt,
  formatForWechat,
  splitForWechat,
} from "./formatter";
import { toolSpecs, validateArguments, mcpTools, visibleToolSpecs } from "./tools-spec";
import { handleRemoteApproval, resolveWorkspaceTarget } from "./runtime";
import type { AppState } from "../state";
import type { BotSessionBinding } from "../types";
import type { ApprovalRequestPayload, MessageItem } from "../types";

function message(overrides: Partial<MessageItem>): MessageItem {
  return {
    id: "1",
    sessionId: "s",
    taskId: null,
    nativeItemId: null,
    seq: 1,
    role: "assistant",
    msgType: "text",
    content: {},
    createdAt: 1,
    ...overrides,
  };
}

describe("bot command parsing", () => {
  it("treats explicit natural interrupts as stop commands", () => {
    expect(parseBotCommand("停止当前任务", false)).toEqual({ type: "stop" });
    expect(parseBotCommand("请停止当前任务！", false)).toEqual({ type: "stop" });
    expect(parseBotCommand("暂停当前任务。", false)).toEqual({ type: "stop" });
    expect(parseBotCommand("实现停止当前任务的按钮", false)).toEqual({
      type: "prompt",
      prompt: "实现停止当前任务的按钮",
    });
  });

  it("preserves titles and targets in session management commands", () => {
    expect(parseBotCommand("/rename 新的 会话名", false)).toEqual({
      type: "rename_session",
      title: "新的 会话名",
    });
    expect(parseBotCommand("/delete", false)).toEqual({
      type: "delete_session",
      target: null,
    });
    expect(parseBotCommand("/delete 老的 会话", false)).toEqual({
      type: "delete_session",
      target: "老的 会话",
    });
  });

  it("parses slash commands and normal prompts", () => {
    expect(parseBotCommand("/help", false)).toEqual({ type: "help" });
    expect(parseBotCommand("/status all", false)).toEqual({
      type: "status",
      all: true,
    });
    expect(parseBotCommand("/peek 2", false)).toEqual({
      type: "peek_session",
      target: "2",
    });
    expect(parseBotCommand("/ws", false)).toEqual({ type: "list_workspaces" });
    expect(parseBotCommand("/approve session", false)).toEqual({
      type: "approve",
      forSession: true,
    });
    expect(parseBotCommand("帮我检查 App.tsx", false)).toEqual({
      type: "prompt",
      prompt: "帮我检查 App.tsx",
    });
    expect(helpText()).toContain("/peek");
  });

  it("only interprets natural approval replies when an approval is pending", () => {
    expect(parseBotCommand("允许", true)).toEqual({
      type: "approve",
      forSession: false,
    });
    expect(parseBotCommand("拒绝", true)).toEqual({ type: "deny" });
    expect(parseBotCommand("允许", false)).toEqual({
      type: "prompt",
      prompt: "允许",
    });
  });
});

describe("bot formatting", () => {
  it("formats headings and balances fenced blocks across chunks", () => {
    let body = "## 检查结果\n\n```rust\n";
    for (let index = 0; index < 40; index += 1) {
      body += `let line_${index} = "some_long_identifier_value_${index}";\n`;
    }
    body += "```\n\n全部检查完毕。";
    const chunks = splitForWechat(body, 320);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0].startsWith("【检查结果】")).toBe(true);
    expect(chunks[0]).toContain("[1/");
    for (const chunk of chunks) {
      const fences = chunk.split("```").length - 1;
      expect(fences % 2).toBe(0);
    }
    expect(formatForWechat("## 标题\ntext")).toBe("【标题】\ntext");
  });

  it("extracts the task reply text ignoring reasoning and other tasks", () => {
    const items = [
      message({
        id: "1",
        taskId: "t1",
        msgType: "reasoning",
        content: { text: "thinking..." },
      }),
      message({
        id: "2",
        taskId: "t1",
        msgType: "agentMessage",
        content: { text: "已修复问题。" },
      }),
      message({
        id: "3",
        taskId: "t2",
        msgType: "text",
        content: { text: "其他任务" },
      }),
    ];
    expect(extractTaskReplyText(items, "t1")).toBe("已修复问题。");
  });

  it("formats approval prompts", () => {
    const request: ApprovalRequestPayload = {
      approvalId: "a",
      runtimeId: "rt",
      sessionId: "s",
      taskId: "t",
      kind: "command",
      summary: "run cleanup",
      detail: { command: "rm -rf ./tmp" },
    };
    const text = formatApprovalPrompt(request, "Orbit");
    expect(text).toContain("待审批请求（项目：Orbit）");
    expect(text).toContain("rm -rf ./tmp");
    expect(text).toContain("回复「允许」");
  });
});

describe("Orbit MCP tool schemas", () => {
  it("requires an explicit project for delegated tasks", () => {
    expect(() => validateArguments("orbit_delegate_task", { title: "任务", prompt: "执行" })).toThrow("workspaceId");
    expect(validateArguments("orbit_delegate_task", { title: "任务", prompt: "执行", workspaceId: "project-id" }).workspaceId).toBe("project-id");
  });
  it("rejects unknown names, invalid targets and unexpected parameters", () => {
    expect(() => validateArguments("computer_use", {})).toThrow("未知");
    expect(() =>
      validateArguments("orbit_delete_session", { path: "/tmp" }),
    ).toThrow("不支持的参数");
    expect(() => validateArguments("orbit_select_session", {})).toThrow("缺少参数");
    expect(() =>
      validateArguments("orbit_select_session", { sessionId: null }),
    ).toThrow("必须是非空字符串");
    expect(() => validateArguments("orbit_rename_session", { title: "  " })).toThrow();
    expect(() => validateArguments("orbit_set_model", { model: 1 })).toThrow();
    expect(validateArguments("orbit_list_sessions", {})).toEqual({});
    expect(toolSpecs().map((tool) => tool.name)).toContain("orbit_delegate_task");
  });

  it("limits report-only scopes to read-only tools and hides delegation", () => {
    const report = mcpTools({
      reportOnly: true,
      botCoordinator: true,
      taskSession: false,
    });
    expect(report.map((tool) => tool.name)).toEqual([
      "orbit_list_sessions",
      "orbit_get_session",
      "orbit_list_models",
      "orbit_list_workspaces",
      "orbit_project_git_status",
      "orbit_project_list_directory",
      "orbit_project_read_file",
      "orbit_project_search",
    ]);
    const task = mcpTools({
      reportOnly: false,
      botCoordinator: true,
      taskSession: true,
    });
    expect(task.some((tool) => tool.name === "orbit_delegate_task")).toBe(false);
    expect(task.every((tool) => tool.annotations !== undefined)).toBe(true);
    const reportSpecs = visibleToolSpecs({
      reportOnly: true,
      botCoordinator: true,
      taskSession: false,
    });
    expect(reportSpecs.map((tool) => tool.name)).not.toContain("orbit_delegate_task");
    expect(reportSpecs.every((tool) => tool.parameters.type === "object")).toBe(true);
    const normalSpecs = visibleToolSpecs({
      reportOnly: false,
      botCoordinator: false,
      taskSession: false,
    });
    expect(normalSpecs.some((tool) => tool.name === "orbit_approve")).toBe(false);
    expect(normalSpecs.some((tool) => tool.name === "orbit_delegate_task")).toBe(false);
    expect(normalSpecs.some((tool) => tool.name === "orbit_project_git_status")).toBe(false);
    const taskSpecs = visibleToolSpecs({
      reportOnly: false,
      botCoordinator: true,
      taskSession: true,
    });
    expect(taskSpecs.some((tool) => tool.name === "orbit_delegate_task")).toBe(false);
    expect(taskSpecs.some((tool) => tool.name === "orbit_approve")).toBe(false);
  });
});

describe("project target resolution", () => {
  it("rejects ambiguous names while allowing an explicit ID or index", () => {
    const projects = [{ id: "a", name: "Orbit" }, { id: "b", name: "Orbit" }, { id: "c", name: "Other" }];
    expect(resolveWorkspaceTarget(projects, "Orbit")).toBeNull();
    expect(resolveWorkspaceTarget(projects, "orb")).toBeNull();
    expect(resolveWorkspaceTarget(projects, "b")?.id).toBe("b");
    expect(resolveWorkspaceTarget(projects, "2")?.id).toBe("b");
    expect(resolveWorkspaceTarget(projects, "oth")?.id).toBe("c");
  });
});

describe("remote approvals", () => {
  it("does not pick an arbitrary request when several approvals are pending", async () => {
    const state = { pendingApprovalsBySession: new Map([["s", [{ approvalId: "a" }, { approvalId: "b" }]]]) } as unknown as AppState;
    const binding = { sessionId: "s" } as BotSessionBinding;
    expect(await handleRemoteApproval(state, binding, "accept")).toContain("多个待审批请求");
  });
});
