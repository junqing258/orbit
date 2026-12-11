import { describe, expect, it } from "vitest";
import type { MessageItem } from "@/lib/ipc/types";
import {
  buildTimeline,
  getMessageText,
  describeActivity,
  splitAssistantTurn,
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
});
