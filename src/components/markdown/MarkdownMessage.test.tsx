import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MarkdownMessage,
  clearMarkdownCacheForTests,
  getMarkdownCacheSizeForTests,
} from "./MarkdownMessage";
import { clearMermaidCacheForTests } from "./MermaidBlock";

const initializeMock = vi.fn();
const renderMock = vi.fn();

vi.mock("mermaid", () => ({
  default: {
    initialize: (...args: unknown[]) => initializeMock(...args),
    render: (...args: unknown[]) => renderMock(...args),
  },
}));

describe("MarkdownMessage mermaid support", () => {
  beforeEach(() => {
    initializeMock.mockReset();
    renderMock.mockReset();
    clearMermaidCacheForTests();
    clearMarkdownCacheForTests();
    document.documentElement.classList.remove("dark");
  });

  afterEach(() => {
    document.documentElement.classList.remove("dark");
  });

  it("renders mermaid fenced blocks as SVG diagrams and toggles source view", async () => {
    renderMock.mockResolvedValue({
      svg: '<svg data-testid="rendered-mermaid"><text>Orbit Flow</text></svg>',
    });

    const markdown = [
      "架构示意：",
      "```mermaid",
      "graph LR",
      "  A[Client] --> B[Codex]",
      "```",
    ].join("\n");

    render(<MarkdownMessage text={markdown} />);

    await waitFor(() => {
      expect(screen.getByTestId("rendered-mermaid")).toBeInTheDocument();
    });

    expect(initializeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
      }),
    );
    expect(renderMock).toHaveBeenCalledWith(
      expect.stringMatching(/^orbit-mermaid-/),
      "graph LR\n  A[Client] --> B[Codex]",
    );

    // Toggle to source view
    fireEvent.click(screen.getByRole("button", { name: "查看 Mermaid 源码" }));
    expect(screen.queryByTestId("rendered-mermaid")).not.toBeInTheDocument();
    expect(screen.getByText(/A\[Client\] --> B\[Codex\]/)).toBeInTheDocument();

    // Toggle back to diagram view
    fireEvent.click(screen.getByRole("button", { name: "查看 Mermaid 图表" }));
    expect(screen.getByTestId("rendered-mermaid")).toBeInTheDocument();
  });

  it("falls back to raw source with an error banner when mermaid syntax is invalid", async () => {
    renderMock.mockRejectedValue(new Error("Syntax error in text"));

    const markdown = "```mermaid\ngraph INVALID ???\n```";
    render(<MarkdownMessage text={markdown} />);

    await waitFor(() => {
      expect(
        screen.getByText(/Mermaid 图表渲染失败，已回退显示源码：Syntax error in text/),
      ).toBeInTheDocument();
    });

    expect(screen.getByText("graph INVALID ???")).toBeInTheDocument();
  });

  it("re-renders mermaid diagram with dark theme when document switches to dark mode", async () => {
    renderMock
      .mockResolvedValueOnce({
        svg: '<svg data-testid="mermaid-light"><text>Light</text></svg>',
      })
      .mockResolvedValueOnce({
        svg: '<svg data-testid="mermaid-dark"><text>Dark</text></svg>',
      });

    render(<MarkdownMessage text={"```mermaid\ngraph TD\n  A --> B\n```"} />);

    await waitFor(() => {
      expect(screen.getByTestId("mermaid-light")).toBeInTheDocument();
    });

    act(() => {
      document.documentElement.classList.add("dark");
    });

    await waitFor(() => {
      expect(screen.getByTestId("mermaid-dark")).toBeInTheDocument();
    });

    expect(initializeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        themeVariables: expect.objectContaining({ darkMode: true }),
      }),
    );
  });

  it("keeps standard code blocks unaffected", () => {
    render(
      <MarkdownMessage text={"```ts\nconst answer = 42;\n```"} />,
    );

    expect(screen.getByText("ts")).toBeInTheDocument();
    expect(screen.getByText(/const/)).toBeInTheDocument();
    expect(renderMock).not.toHaveBeenCalled();
  });

  it("caches compiled markdown output across remounts without duplicating entries", () => {
    const sample = "## 缓存验证\n\n```ts\nconst cached = true;\n```";
    const first = render(<MarkdownMessage text={sample} />);
    expect(getMarkdownCacheSizeForTests()).toBe(1);
    first.unmount();

    render(<MarkdownMessage text={sample} />);
    expect(getMarkdownCacheSizeForTests()).toBe(1);
    expect(screen.getByRole("heading", { name: "缓存验证" })).toBeInTheDocument();
  });

  it("renders process variant with smaller font size and muted typography", () => {
    render(
      <MarkdownMessage
        variant="process"
        text={"**重点步骤**\n\n检查 `AssistantTurn.tsx` 样式。"}
      />,
    );

    const wrapper = screen.getByText("重点步骤").closest(".orbit-markdown");
    expect(wrapper?.className).toContain("text-[12px]");
    expect(wrapper?.className).toContain("text-mute/90");
    expect(screen.getByText("重点步骤").className).toContain("text-steel");
    expect(screen.getByText("AssistantTurn.tsx").className).toContain("text-steel");
  });
});
