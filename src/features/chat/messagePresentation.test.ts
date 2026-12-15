import { describe, expect, it } from "vitest";
import type { MessageItem } from "@/lib/ipc/types";
import {
  buildSessionTimeline,
  buildTimeline,
  getMessageText,
  describeActivity,
  splitAssistantTurn,
  splitThinkingSections,
} from "./messagePresentation";

function item(
  id: string,
  msgType: string,
  content: Record<string, unknown>,
  role = "assistant",
): MessageItem {
  return {
    id,
    nativeItemId: id,
    sessionId: "s1",
    taskId: "t1",
    seq: 1,
    role,
    msgType,
    content,
    createdAt: 1000,
  };
}

describe("message presentation", () => {
  it("shows a readable automatic-report receipt while retaining raw result data", () => {
    const report = item("report", "text", { text: "internal result JSON with source IDs and detailed output", orbitTaskReportId: "worker-task", orbitDisplayText: "收到任务会话的执行结果，正在主会话汇总。" }, "user");
    expect(getMessageText(report)).toBe("收到任务会话的执行结果，正在主会话汇总。");
    expect(report.content.text).toContain("detailed output");
  });

  it("describes delegated agents and their results", () => {
    const activity = describeActivity(item("spawn", "collabAgentToolCall", {
      tool: "spawnAgent", status: "completed", prompt: "检查接口",
      receiverThreadIds: ["child"],
      agentsStates: { child: { status: "completed", message: "接口正常" } },
    }));
    expect(activity.label).toBe("创建子 agent");
    expect(activity.detail).toContain("检查接口");
    expect(activity.detail).toContain("接口正常");
    expect(activity.detail).toContain("child");
    expect(describeActivity(item("wait", "collabAgentToolCall", {
      tool: "wait", status: "inProgress",
    })).status).toBe("running");
    expect(describeActivity(item("active", "subAgentActivity", {
      kind: "started", agentPath: "/root/review", agentThreadId: "child",
    }))).toMatchObject({ label: "子 agent 已启动 · /root/review", status: "running" });
    expect(describeActivity(item("done", "subAgentActivity", {
      kind: "completed", agentPath: "/root/review",
    })).status).toBe("completed");
  });

  it("reads native reasoning summaries and command output without printing raw item JSON", () => {
    expect(
      getMessageText(
        item("r", "reasoning", {
          summary: [{ type: "summary_text", text: "检查项目结构" }],
        }),
      ),
    ).toBe("检查项目结构");
    expect(
      getMessageText(
        item("c", "commandExecution", {
          command: "pnpm test",
          aggregatedOutput: "8 tests passed",
          text: "8 tests",
        }),
      ),
    ).toBe("8 tests passed");
    expect(
      describeActivity(
        item("read", "commandExecution", {
          command: "cat src/App.tsx",
          commandActions: [{ type: "read", path: "src/App.tsx" }],
          status: "completed",
        }),
      ).label,
    ).toContain("src/App.tsx");
    expect(
      describeActivity(
        item("mcp", "mcpToolCall", {
          server: "github",
          tool: "search",
          status: "failed",
          error: { message: "offline" },
        }),
      ).status,
    ).toBe("failed");
  });

  it("describes web search activity with query and result details", () => {
    const activity = describeActivity(
      item("search", "webSearch", {
        query: "Orbit release",
        provider: "tavily",
        status: "completed",
        text: "1. Orbit\nhttps://example.com/orbit\nAgent workspace",
      }),
    );
    expect(activity).toMatchObject({
      kind: "search",
      label: "搜索 Orbit release",
      status: "completed",
    });
    expect(activity.detail).toContain("https://example.com/orbit");
  });

  it("orders a late user RPC response before its streamed assistant messages", () => {
    const user = {
      ...item("u", "text", { text: "review" }, "user"),
      createdAt: 100,
    };
    const reply = {
      ...item("a", "agentMessage", { text: "done" }),
      createdAt: 200,
    };
    const rows = buildTimeline([reply, user]);
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(rows[1].id).toBe("u:reply");
  });

  it("groups intermediate commentary and tools while leaving the final reply visible", () => {
    const messages = [
      item("r", "reasoning", { summary: [{ text: "准备检查" }] }),
      item("a1", "agentMessage", { text: "先读取配置", phase: "commentary" }),
      item("c", "commandExecution", {
        command: "cat package.json",
        status: "completed",
      }),
      item("a2", "agentMessage", { text: "检查完成", phase: "final_answer" }),
    ];
    const result = splitAssistantTurn(messages, false);
    expect(result.process.map((message) => message.id)).toEqual([
      "r",
      "a1",
      "c",
    ]);
    expect(result.responses.map((message) => message.id)).toEqual(["a2"]);
    expect(
      splitAssistantTurn([item("plain", "text", { text: "你好" })], false)
        .responses,
    ).toHaveLength(1);
  });

  it("shows the dispatching user message before the thinking turn and keeps row keys stable after persistence", () => {
    const dispatching = {
      id: "queue-1",
      prompt: "第一条提问",
      startedAt: 1000,
      existingMessageIds: {},
    };
    const pendingRows = buildSessionTimeline({
      sessionId: "s1",
      messages: [],
      dispatching,
      timings: {},
      messageRowKeys: {},
      isBusy: true,
    });
    expect(pendingRows.map((row) => [row.kind, row.id])).toEqual([
      ["user", "queue-1"],
      ["assistant", "queue-1:reply"],
    ]);
    expect(
      pendingRows[0].kind === "user" && getMessageText(pendingRows[0].message),
    ).toBe("第一条提问");

    const streamedAssistant = {
      ...item("stream-1", "reasoning", { text: "先分析" }),
      createdAt: 1050,
    };
    const streamingBeforeAck = buildSessionTimeline({
      sessionId: "s1",
      messages: [streamedAssistant],
      dispatching,
      timings: {},
      messageRowKeys: {},
      isBusy: true,
    });
    expect(streamingBeforeAck.map((row) => [row.kind, row.id])).toEqual([
      ["user", "queue-1"],
      ["assistant", "queue-1:reply"],
    ]);

    const persistedUser = {
      ...item("db-user-1", "text", { text: "第一条提问" }, "user"),
      createdAt: 1020,
    };
    const resolvedRows = buildSessionTimeline({
      sessionId: "s1",
      messages: [persistedUser, streamedAssistant],
      dispatching: undefined,
      timings: { "db-user-1": { startedAt: 1000 } },
      messageRowKeys: { "db-user-1": "queue-1" },
      isBusy: true,
    });
    expect(resolvedRows.map((row) => [row.kind, row.id])).toEqual([
      ["user", "queue-1"],
      ["assistant", "queue-1:reply"],
    ]);
  });

  it("places a dispatching follow-up after prior turns and deduplicates concurrent history reloads", () => {
    const firstUser = {
      ...item("u1", "text", { text: "继续" }, "user"),
      createdAt: 2000,
    };
    const firstReply = {
      ...item("a1", "agentMessage", { text: "好的" }),
      createdAt: 2000,
    };
    const dispatching = {
      id: "queue-2",
      prompt: "继续",
      startedAt: 2000,
      existingMessageIds: { u1: true as const, a1: true as const },
    };

    // Repeated prompt with same-ms timestamp still appends after prior assistant reply
    const followUpRows = buildSessionTimeline({
      sessionId: "s1",
      messages: [firstUser, firstReply],
      dispatching,
      timings: { u1: { startedAt: 1900 } },
      messageRowKeys: {},
      isBusy: true,
    });
    expect(followUpRows.map((row) => [row.kind, row.id])).toEqual([
      ["user", "u1"],
      ["assistant", "u1:reply"],
      ["user", "queue-2"],
      ["assistant", "queue-2:reply"],
    ]);

    // If history reload already returns the newly persisted user message mid-RPC, do not duplicate it
    const newlyPersistedUser = {
      ...item("db-u2", "text", { text: "继续" }, "user"),
      createdAt: 2010,
    };
    const reloadedRows = buildSessionTimeline({
      sessionId: "s1",
      messages: [firstUser, firstReply, newlyPersistedUser],
      dispatching,
      timings: { u1: { startedAt: 1900 } },
      messageRowKeys: {},
      isBusy: true,
    });
    expect(reloadedRows.map((row) => [row.kind, row.id])).toEqual([
      ["user", "u1"],
      ["assistant", "u1:reply"],
      ["user", "queue-2"],
      ["assistant", "queue-2:reply"],
    ]);
  });

  it("splits thinking text into collapsible titled sections and plain paragraphs without breaking code fences", () => {
    const titled = splitThinkingSections(
      [
        "**检查样式定义**",
        "",
        "先查看 globals.css。",
        "",
        "补充确认暗色模式。",
        "",
        "### 修改组件",
        "更新 AssistantTurn 样式。",
      ].join("\n"),
    );
    expect(titled).toEqual([
      {
        title: "检查样式定义",
        preview: "检查样式定义",
        body: "先查看 globals.css。\n\n补充确认暗色模式。",
        hasExplicitTitle: true,
      },
      {
        title: "修改组件",
        preview: "修改组件",
        body: "更新 AssistantTurn 样式。",
        hasExplicitTitle: true,
      },
    ]);

    const plainWithCode = splitThinkingSections(
      [
        "先核对 `package.json` 中的依赖。",
        "",
        "```ts",
        "const a = 1;",
        "",
        "**not a title**",
        "```",
        "",
        "最后运行测试。",
      ].join("\n"),
    );
    expect(plainWithCode).toHaveLength(3);
    expect(plainWithCode[0]).toMatchObject({
      preview: "先核对 package.json 中的依赖。",
      hasExplicitTitle: false,
    });
    expect(plainWithCode[1]).toMatchObject({
      preview: "代码块 (ts)",
      hasExplicitTitle: false,
    });
    expect(plainWithCode[1].body).toContain("**not a title**");
    expect(plainWithCode[2]).toMatchObject({
      preview: "最后运行测试。",
      hasExplicitTitle: false,
    });
  });
});
