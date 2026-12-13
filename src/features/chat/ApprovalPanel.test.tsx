import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRequestPayload } from "@/lib/ipc/types";
import { ApprovalPanel } from "./ApprovalPanel";

const request: ApprovalRequestPayload = {
  approvalId: "approval", runtimeId: "runtime", sessionId: "session",
  taskId: "task", kind: "item/commandExecution/requestApproval",
  summary: "", detail: {},
};

function renderRequest(overrides: Partial<ApprovalRequestPayload>) {
  render(<ApprovalPanel approvals={[{ ...request, ...overrides }]} onRespond={vi.fn()} />);
}

describe("approval content", () => {
  it("shows the command from details when the summary is blank", () => {
    renderRequest({ summary: "  ", detail: { reason: "", command: "pnpm test" } });
    expect(screen.getByText("pnpm test").tagName).toBe("PRE");
  });
  it("shows array commands when the summary is missing", () => {
    renderRequest({ detail: { command: ["git", "status"] } });
    expect(screen.getByText("git status")).toBeVisible();
  });
  it("preserves the original summary", () => {
    renderRequest({ summary: "修改文件", detail: { command: "pnpm test" } });
    expect(screen.getByText("修改文件")).toBeVisible();
  });
  it("shows structured details when there is no textual summary", () => {
    renderRequest({ detail: { changes: { "src/App.tsx": "update" } } });
    expect(screen.getByText(/src\/App.tsx/)).toBeVisible();
  });
  it("explains missing details instead of rendering an empty box", () => {
    renderRequest({});
    expect(screen.getByText("此请求未提供操作详情，请谨慎审批。")).toBeVisible();
  });
});
