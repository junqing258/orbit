import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageItem } from "@/lib/ipc/types";
import { AssistantTurn } from "./AssistantTurn";

describe("AssistantTurn", () => {
  it("discloses reasoning and nested tool output while keeping the answer visible", () => {
    const base = { sessionId: "s", taskId: "t", nativeItemId: null, seq: 1, role: "assistant", createdAt: 1000 };
    const messages: MessageItem[] = [
      { ...base, id: "r", msgType: "reasoning", content: { summary: [{ text: "检查依赖是否兼容" }] } },
      { ...base, id: "c", msgType: "commandExecution", content: { command: "pnpm test", status: "completed", aggregatedOutput: "All 8 tests passed" } },
      { ...base, id: "a", msgType: "agentMessage", content: { text: "修复已完成", phase: "final_answer" } },
    ];
    render(<AssistantTurn messages={messages} running={false} timing={{ startedAt: 1000, completedAt: 58000 }} />);
    expect(screen.getByText("修复已完成")).toBeVisible();
    expect(screen.queryByText("检查依赖是否兼容")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /用时 57s/ }));
    expect(screen.getByText("检查依赖是否兼容")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /调用了 1 个工具/ }));
    fireEvent.click(screen.getByRole("button", { name: /pnpm test/ }));
    expect(screen.getByText(/All 8 tests passed/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /用时 57s/ }));
    expect(screen.queryByText(/All 8 tests passed/)).not.toBeInTheDocument();
    expect(screen.getByText("修复已完成")).toBeVisible();
  });
});
