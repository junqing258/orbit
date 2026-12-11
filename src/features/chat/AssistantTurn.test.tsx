import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { MessageItem } from "@/lib/ipc/types";
import { AssistantTurn } from "./AssistantTurn";

describe("AssistantTurn", () => {
  it("does not render empty completed reasoning as an ongoing thought", () => {
    const base = { sessionId: "s", taskId: "t", nativeItemId: null, seq: 1, role: "assistant", createdAt: 1000 };
    render(<AssistantTurn running={false} messages={[
      { ...base, id: "r", msgType: "reasoning", content: { summary: [], content: [], orbitStatus: "completed" } },
      { ...base, id: "a", msgType: "agentMessage", content: { text: "已完成检查", phase: "final_answer" } },
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: "已完成" }));
    expect(screen.queryByText("正在思考…")).not.toBeInTheDocument();
    expect(screen.queryByText("思考摘要")).not.toBeInTheDocument();
    expect(screen.getByText("本轮没有可展示的过程记录")).toBeVisible();
    expect(screen.getByText("已完成检查")).toBeVisible();
  });

  it("discloses reasoning and nested tool output while keeping the answer visible", () => {
    const base = {
      sessionId: "s",
      taskId: "t",
      nativeItemId: null,
      seq: 1,
      role: "assistant",
      createdAt: 1000,
    };
    const messages: MessageItem[] = [
      {
        ...base,
        id: "r",
        msgType: "reasoning",
        content: { summary: [{ text: "检查依赖是否兼容" }] },
      },
      {
        ...base,
        id: "c",
        msgType: "commandExecution",
        content: {
          command: "pnpm test",
          status: "completed",
          aggregatedOutput: "All 8 tests passed",
        },
      },
      {
        ...base,
        id: "a",
        msgType: "agentMessage",
        content: { text: "修复已完成", phase: "final_answer" },
      },
    ];
    render(
      <AssistantTurn
        messages={messages}
        running={false}
        timing={{ startedAt: 1000, completedAt: 58000 }}
      />,
    );
    expect(screen.getByText("修复已完成")).toBeVisible();
    expect(screen.queryByText("检查依赖是否兼容")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /用时 57s/ }));
    expect(screen.queryByText("检查依赖是否兼容")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /思考摘要/ }));
    expect(screen.getByText("检查依赖是否兼容")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /调用了 1 个工具/ }));
    fireEvent.click(screen.getByRole("button", { name: /pnpm test/ }));
    expect(screen.getByText(/All 8 tests passed/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /用时 57s/ }));
    expect(screen.queryByText(/All 8 tests passed/)).not.toBeInTheDocument();
    expect(screen.getByText("修复已完成")).toBeVisible();
  });

  it("renders thinking like tool calls: icon first, collapsed by default, nested sections foldable", () => {
    const base = {
      sessionId: "s",
      taskId: "t",
      nativeItemId: null,
      seq: 1,
      role: "assistant",
      createdAt: 1000,
    };
    const messages: MessageItem[] = [
      {
        ...base,
        id: "r-titled",
        msgType: "reasoning",
        content: {
          summary: [
            { text: "**检查样式**\n\n确认字体大小和颜色层次。" },
            { text: "**核对交互**\n\n验证段落折叠按钮状态。" },
          ],
        },
      },
      {
        ...base,
        id: "a",
        msgType: "agentMessage",
        content: { text: "已完成调整", phase: "final_answer" },
      },
    ];

    render(
      <AssistantTurn
        messages={messages}
        running={false}
        timing={{ startedAt: 1000, completedAt: 12000 }}
      />,
    );

    const toggle = screen.getByRole("button", { name: /用时 11s/ });
    expect(toggle.className).toContain("text-mute");
    fireEvent.click(toggle);

    // Group header mirrors the tool group: collapsed by default, icon before label
    const group = screen.getByRole("button", { name: /思考摘要 · 2 段/ });
    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(group.firstElementChild?.tagName.toLowerCase()).toBe("svg");
    expect(screen.queryByRole("button", { name: "检查样式" })).not.toBeInTheDocument();
    fireEvent.click(group);

    // Section rows mirror tool rows: collapsed by default
    const section = screen.getByRole("button", { name: "检查样式" });
    expect(section).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("确认字体大小和颜色层次。")).not.toBeInTheDocument();
    fireEvent.click(section);
    const body = screen.getByText("确认字体大小和颜色层次。").closest(".orbit-markdown");
    expect(body?.className).toContain("text-[12px]");
    expect(body?.className).toContain("text-mute/90");
    expect(screen.queryByText("验证段落折叠按钮状态。")).not.toBeInTheDocument();
    fireEvent.click(section);
    expect(screen.queryByText("确认字体大小和颜色层次。")).not.toBeInTheDocument();

    expect(
      screen.getByText("已完成调整").closest(".orbit-markdown")?.className,
    ).toContain("text-[14px]");
  });
});
