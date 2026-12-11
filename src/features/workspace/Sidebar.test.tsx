import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { Sidebar } from "./Sidebar";
import { ipc } from "@/lib/ipc/client";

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

  it("opens a menu without selecting the row and saves a trimmed name", async () => {
    const user = userEvent.setup();
    const session = useSessionStore.getState().sessionsByWorkspace["ws-1"][1];
    const rename = vi.spyOn(ipc, "sessionRename").mockResolvedValue({ ...session, title: "审核方案", updatedAt: 1000 });
    render(<Sidebar />);
    await user.click(screen.getByRole("button", { name: "会话菜单 长列表会话 #2" }));
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");
    await user.click(screen.getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "会话名称" });
    await user.clear(input);
    await user.type(input, "   ");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await user.clear(input);
    await user.type(input, " 审核方案 ");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(rename).toHaveBeenCalledWith("sess-2", "审核方案");
    expect(screen.getByRole("button", { name: "审核方案" })).toBeInTheDocument();
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");
  });

  it("archives the current session and restores it from the archive list", async () => {
    const user = userEvent.setup();
    const archive = vi.spyOn(ipc, "sessionArchive").mockResolvedValue();
    render(<Sidebar />);
    await user.click(screen.getByRole("button", { name: "会话菜单 长列表会话 #1" }));
    await user.click(screen.getByRole("menuitem", { name: "归档" }));
    await user.click(screen.getByRole("button", { name: "归档会话" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(archive).toHaveBeenCalledWith("sess-1", true);
    expect(screen.queryByRole("button", { name: "长列表会话 #1" })).not.toBeInTheDocument();
    expect(useSessionStore.getState().activeSessionId).toBe("sess-2");
    await user.click(screen.getByRole("button", { name: "已归档" }));
    expect(screen.getByText("已归档 (1)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "会话菜单 长列表会话 #1" }));
    await user.click(screen.getByRole("menuitem", { name: "恢复会话" }));
    await user.click(screen.getByRole("button", { name: "恢复会话" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(archive).toHaveBeenLastCalledWith("sess-1", false);
    await user.click(screen.getByRole("button", { name: "返回会话" }));
    expect(screen.getByRole("button", { name: "长列表会话 #1" })).toBeInTheDocument();
  });

  it("requires delete confirmation, retains the session on failure, and allows retry", async () => {
    const user = userEvent.setup();
    const remove = vi.spyOn(ipc, "sessionDelete").mockRejectedValueOnce(new Error("删除失败")).mockResolvedValue();
    render(<Sidebar />);
    await user.click(screen.getByRole("button", { name: "会话菜单 长列表会话 #1" }));
    await user.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "删除会话" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("删除失败");
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");
    await user.click(screen.getByRole("button", { name: "删除会话" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "长列表会话 #1" })).not.toBeInTheDocument();
    expect(useSessionStore.getState().activeSessionId).toBe("sess-2");
  });

  it("disables archive and delete while running and supports keyboard menu navigation", async () => {
    const user = userEvent.setup();
    useSessionStore.getState().updateSessionStatus("sess-1", "running");
    render(<Sidebar />);
    await user.click(screen.getByRole("button", { name: "会话菜单 长列表会话 #1" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "归档" })).toBeDisabled();
    expect(within(menu).getByRole("menuitem", { name: "删除" })).toBeDisabled();
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "重命名" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the session menu on right-click without selecting the row and runs actions", async () => {
    const user = userEvent.setup();
    const session = useSessionStore.getState().sessionsByWorkspace["ws-1"][1];
    const rename = vi.spyOn(ipc, "sessionRename").mockResolvedValue({ ...session, title: "右键重命名", updatedAt: 1000 });
    render(<Sidebar />);

    const rowButton = screen.getByRole("button", { name: "长列表会话 #2" });
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 96, clientY: 140, button: 2 });
    fireEvent(rowButton, event);

    expect(event.defaultPrevented).toBe(true);
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");

    const menu = await screen.findByRole("menu", { name: "会话操作 长列表会话 #2" });
    await user.click(within(menu).getByRole("menuitem", { name: "重命名" }));
    const input = screen.getByRole("textbox", { name: "会话名称" });
    await user.clear(input);
    await user.type(input, "右键重命名");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(rename).toHaveBeenCalledWith("sess-2", "右键重命名");
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");
  });

  it("switches to the newly right-clicked session menu and supports right-click in archive list", async () => {
    const user = userEvent.setup();
    vi.spyOn(ipc, "sessionArchive").mockResolvedValue();
    render(<Sidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "长列表会话 #1" }), { clientX: 80, clientY: 100, button: 2 });
    expect(await screen.findByRole("menu", { name: "会话操作 长列表会话 #1" })).toBeInTheDocument();

    // Simulate real browser sequence: pointerdown outside closes the previous menu, then contextmenu opens the new one
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: "长列表会话 #3" }) });
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "会话操作 长列表会话 #1" })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole("menu", { name: "会话操作 长列表会话 #3" })).toBeInTheDocument();
    expect(useSessionStore.getState().activeSessionId).toBe("sess-1");

    // Archive via right-click menu, then verify right-click in archive list shows 恢复会话
    await user.click(screen.getByRole("menuitem", { name: "归档" }));
    await user.click(screen.getByRole("button", { name: "归档会话" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "已归档" }));
    fireEvent.contextMenu(screen.getByRole("button", { name: "长列表会话 #3" }), { clientX: 90, clientY: 110, button: 2 });
    const archivedMenu = await screen.findByRole("menu", { name: "会话操作 长列表会话 #3" });
    expect(within(archivedMenu).getByRole("menuitem", { name: "恢复会话" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
