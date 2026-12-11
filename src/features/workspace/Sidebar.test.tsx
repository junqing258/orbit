import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { Sidebar } from "./Sidebar";

describe("Sidebar session list virtualization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(224);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Orbit",
          rootPath: "/tmp/orbit",
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 1,
        },
      ],
      activeWorkspaceId: "ws-1",
      loading: false,
    });

    useProviderStore.setState({
      providers: [],
      defaultProviderId: null,
      ccswitchStatus: null,
      refreshing: false,
      modelsByProvider: {},
      fetchedModelKeys: {},
      loadingModelsKey: null,
    });

    const sessions = Array.from({ length: 300 }, (_, i) => ({
      id: `sess-${i + 1}`,
      workspaceId: "ws-1",
      nativeSessionId: null,
      agentType: "codex" as const,
      providerId: null,
      model: "gpt-5.3-codex",
      reasoningEffort: "medium",
      title: `长列表会话 #${i + 1}`,
      status: "idle" as const,
      isArchived: false,
      createdAt: i + 1,
      updatedAt: i + 1,
    }));

    useSessionStore.setState({
      sessionsByWorkspace: { "ws-1": sessions },
      activeSessionId: "sess-1",
      scrollOffsets: {},
      titleUpdates: {},
    });
  });

  it("renders only the visible window for 300 sessions and handles selection", () => {
    const { container } = render(<Sidebar />);

    expect(screen.getByText("会话列表 (300)")).toBeInTheDocument();
    const renderedRows = container.querySelectorAll("[data-session-index]");
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(40);

    fireEvent.click(screen.getByRole("button", { name: "长列表会话 #2" }));
    expect(useSessionStore.getState().activeSessionId).toBe("sess-2");
  });
});
