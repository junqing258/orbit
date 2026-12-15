import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc/client";
import type { RequestRouteDiagnostic } from "@/lib/ipc/types";
import { useSessionStore } from "@/stores/sessionStore";
import { RequestDiagnostics } from "./RequestDiagnostics";

const route: RequestRouteDiagnostic = {
  runtimeId: "rt-test", sessionId: "session-1", taskId: "task-1", nativeSessionId: "thread-1",
  nativeTurnId: "turn-1", providerId: "ccswitch:deepseek", configVersion: "snapshot-1",
  model: "deepseek-flash", modelProvider: "orbit_session",
  selectedBaseUrl: "https://api.deepseek.com", effectiveBaseUrl: "https://api.deepseek.com/",
  endpoint: "https://api.deepseek.com/responses", configSource: "codex_config",
  observedEndpoint: null, status: "running", startedAt: 1000, finishedAt: null,
};

describe("request routing diagnostics", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ activeSessionId: "session-1" });
  });

  it("shows the child process endpoint and explicitly marks network evidence as unavailable", async () => {
    const list = vi.spyOn(ipc, "requestRouteList").mockResolvedValue([route]);
    render(<RequestDiagnostics />);
    expect(await screen.findByText("https://api.deepseek.com/responses")).toBeVisible();
    expect(screen.getByText(/尚未观测到网络地址/)).toBeVisible();
    expect(screen.getByText("Codex 进程配置")).toBeVisible();
    expect(list).toHaveBeenCalledWith("session-1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("highlights actual request addresses that differ from the effective config", async () => {
    vi.spyOn(ipc, "requestRouteList").mockResolvedValue([{ ...route,
      observedEndpoint: "https://www.juapi.net/v1/responses", status: "failed",
    }]);
    render(<RequestDiagnostics />);
    expect(await screen.findByRole("alert")).toHaveTextContent("请求地址与配置不一致");
    expect(screen.getByText("https://www.juapi.net/v1/responses")).toBeVisible();
  });

  it("shows refresh failures while retaining the last diagnostic result", async () => {
    vi.spyOn(ipc, "requestRouteList").mockResolvedValueOnce([route]).mockRejectedValueOnce("诊断连接已断开");
    render(<RequestDiagnostics />);
    await screen.findByText("https://api.deepseek.com/responses");
    fireEvent.click(screen.getByRole("button", { name: "刷新请求路由" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("诊断连接已断开"));
    expect(screen.getByText("https://api.deepseek.com/responses")).toBeVisible();
  });

  it("does not show a previous session's delayed diagnostics after switching sessions", async () => {
    let resolveOld!: (routes: RequestRouteDiagnostic[]) => void;
    vi.spyOn(ipc, "requestRouteList")
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce([{ ...route, sessionId: "session-2", endpoint: "https://other.example/responses" }]);
    render(<RequestDiagnostics />);
    act(() => useSessionStore.setState({ activeSessionId: "session-2" }));
    await screen.findByText("https://other.example/responses");
    await act(async () => resolveOld([route]));
    expect(screen.queryByText("https://api.deepseek.com/responses")).not.toBeInTheDocument();
  });

  it("maps kernel_config routes from the built-in kernel", async () => {
    vi.spyOn(ipc, "requestRouteList").mockResolvedValue([
      {
        ...route,
        configSource: "kernel_config",
        modelProvider: "openai-responses",
        endpoint: "https://api.deepseek.com/responses",
      },
    ]);
    render(<RequestDiagnostics />);
    expect(await screen.findByText("独立内核配置")).toBeVisible();
    expect(screen.getByText("openai-responses")).toBeVisible();
  });

  it("copies the diagnostic snapshot for troubleshooting", async () => {
    vi.spyOn(ipc, "requestRouteList").mockResolvedValue([route]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      render(<RequestDiagnostics />);
      await screen.findByText("https://api.deepseek.com/responses");
      fireEvent.click(screen.getByRole("button", { name: "复制路由诊断" }));
      expect(await screen.findByRole("status")).toHaveTextContent("诊断已复制");
      expect(JSON.parse(writeText.mock.calls[0][0])).toEqual([route]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
