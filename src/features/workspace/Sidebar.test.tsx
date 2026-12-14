import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBotStore } from "@/stores/botStore";
import { useProviderStore } from "@/stores/providerStore";
import { useSessionStore } from "@/stores/sessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { Sidebar } from "./Sidebar";
import { ipc } from "@/lib/ipc/client";

/** Session menus are right-click only, so tests open them the same way. */
function openContextMenu(target: HTMLElement) {
  fireEvent.contextMenu(target, { clientX: 96, clientY: 140, button: 2 });
}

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
      pinnedWorkspaceIds: [],
      collapsedWorkspaceIds: [],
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

  it("caps sessions per project at 5 by default, expands with virtualization for 300 sessions, and handles selection", async () => {
    const user = userEvent.setup();
    const { container } = render(<Sidebar />);

    expect(screen.getByText("项目 (1)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Orbit" })).toBeInTheDocument();

    // Initially capped at 5 sessions + "展开显示"
    expect(container.querySelectorAll("[data-session-index]")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "长列表会话 #5" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "长列表会话 #6" })).not.toBeInTheDocument();

    // Expanding shows more sessions via virtualization (only visible window rendered)
    await user.click(screen.getByRole("button", { name: "展开显示 Orbit 的更多会话" }));
    const renderedRows = container.querySelectorAll("[data-session-index]");
    expect(renderedRows.length).toBeGreaterThan(5);
    expect(renderedRows.length).toBeLessThan(40);

    fireEvent.click(screen.getByRole("button", { name: "长列表会话 #2" }));
    expect(useSessionStore.getState().activeSessionId).toBe("sess-2");
  });

  it("opens the Bot workspace without displaying session tabs", async () => {
    const user = userEvent.setup();
    const sample = useSessionStore.getState().sessionsByWorkspace["ws-1"][0];
    useSessionStore.setState((state) => ({ sessionsByWorkspace: { ...state.sessionsByWorkspace, __bot__: [{ ...sample, id: "bot-session", workspaceId: "__bot__", title: "微信 Bot 会话" }] } }));
    render(<Sidebar />);
    expect(screen.getByRole("button", { name: "新建会话" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /^Bot/ }));
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("__bot__");
    expect(screen.getByRole("button", { name: "新建会话" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "微信 Bot 会话" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "＋ 新建 Bot 会话" })).not.toBeInTheDocument();
  });

  it("opens a menu without selecting the row and saves a trimmed name", async () => {
    const user = userEvent.setup();
    expect(screen.queryByRole("button", { name: /^会话菜单 / })).not.toBeInTheDocument();
    const session = useSessionStore.getState().sessionsByWorkspace["ws-1"][1];
    const rename = vi.spyOn(ipc, "sessionRename").mockResolvedValue({ ...session, title: "审核方案", updatedAt: 1000 });
    render(<Sidebar />);
    openContextMenu(screen.getByRole("button", { name: "长列表会话 #2" }));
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
    openContextMenu(screen.getByRole("button", { name: "长列表会话 #1" }));
    await user.click(screen.getByRole("menuitem", { name: "归档" }));
    await user.click(screen.getByRole("button", { name: "归档会话" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(archive).toHaveBeenCalledWith("sess-1", true);
    expect(screen.queryByRole("button", { name: "长列表会话 #1" })).not.toBeInTheDocument();
    expect(useSessionStore.getState().activeSessionId).toBe("sess-2");
    await user.click(screen.getByRole("button", { name: "已归档" }));
    expect(screen.getByText("已归档 (1)")).toBeInTheDocument();
    openContextMenu(screen.getByRole("button", { name: "长列表会话 #1" }));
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
    openContextMenu(screen.getByRole("button", { name: "长列表会话 #1" }));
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
    openContextMenu(screen.getByRole("button", { name: "长列表会话 #1" }));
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

  it("groups sessions under their respective projects, switches workspace on session click, and collapses without hijacking active chat", async () => {
    const user = userEvent.setup();
    useWorkspaceStore.setState({
      workspaces: [
        {
          id: "ws-1",
          name: "Orbit",
          rootPath: "/tmp/orbit",
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 2,
        },
        {
          id: "ws-2",
          name: "dove",
          rootPath: "/tmp/dove",
          createdAt: 1,
          updatedAt: 1,
          lastOpenedAt: 1,
        },
      ],
      activeWorkspaceId: "ws-1",
      pinnedWorkspaceIds: [],
      collapsedWorkspaceIds: [],
    });
    useSessionStore.setState({
      sessionsByWorkspace: {
        "ws-1": [
          {
            id: "s-orbit-1",
            workspaceId: "ws-1",
            nativeSessionId: null,
            agentType: "codex",
            providerId: null,
            model: "gpt-5.3-codex",
            reasoningEffort: "medium",
            title: "Orbit 架构梳理",
            status: "idle",
            isArchived: false,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        "ws-2": [
          {
            id: "s-dove-1",
            workspaceId: "ws-2",
            nativeSessionId: null,
            agentType: "codex",
            providerId: null,
            model: "gpt-5.3-codex",
            reasoningEffort: "medium",
            title: "查找短视频 Skill 双目录原因",
            status: "idle",
            isArchived: false,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      },
      activeSessionId: "s-orbit-1",
    });

    render(<Sidebar />);

    expect(screen.getByText("项目 (2)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Orbit 架构梳理" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "查找短视频 Skill 双目录原因" })).toBeInTheDocument();

    // Collapse "dove" without hijacking active session in Orbit
    await user.click(screen.getByRole("button", { name: "dove" }));
    expect(screen.queryByRole("button", { name: "查找短视频 Skill 双目录原因" })).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("ws-1");
    expect(useSessionStore.getState().activeSessionId).toBe("s-orbit-1");

    // Expand "dove" and click its session -> switches both workspace & session
    await user.click(screen.getByRole("button", { name: "dove" }));
    await user.click(screen.getByRole("button", { name: "查找短视频 Skill 双目录原因" }));
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("ws-2");
    expect(useSessionStore.getState().activeSessionId).toBe("s-dove-1");
  });

  it("supports project menu actions: pin, rename, archive all chats, new chat in project, and remove project", async () => {
    const user = userEvent.setup();
    const renameWs = vi.spyOn(ipc, "workspaceRename").mockResolvedValue();
    const removeWs = vi.spyOn(ipc, "workspaceRemove").mockResolvedValue();
    const archiveSess = vi.spyOn(ipc, "sessionArchive").mockResolvedValue();
    const createSess = vi.spyOn(ipc, "sessionCreate").mockResolvedValue({
      id: "s-dove-new",
      workspaceId: "ws-2",
      nativeSessionId: null,
      agentType: "codex",
      providerId: null,
      model: "gpt-5.3-codex",
      reasoningEffort: "medium",
      title: "新会话",
      status: "idle",
      isArchived: false,
      createdAt: 10,
      updatedAt: 10,
    });

    useWorkspaceStore.setState({
      workspaces: [
        { id: "ws-1", name: "Orbit", rootPath: "/tmp/orbit", createdAt: 1, updatedAt: 1, lastOpenedAt: 2 },
        { id: "ws-2", name: "dove", rootPath: "/tmp/dove", createdAt: 1, updatedAt: 1, lastOpenedAt: 1 },
      ],
      activeWorkspaceId: "ws-1",
      pinnedWorkspaceIds: [],
      collapsedWorkspaceIds: [],
    });
    useSessionStore.setState({
      sessionsByWorkspace: {
        "ws-1": [
          {
            id: "s-1",
            workspaceId: "ws-1",
            nativeSessionId: null,
            agentType: "codex",
            providerId: null,
            model: "gpt-5.3-codex",
            reasoningEffort: "medium",
            title: "Orbit 会话",
            status: "idle",
            isArchived: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        "ws-2": [
          {
            id: "s-2",
            workspaceId: "ws-2",
            nativeSessionId: null,
            agentType: "codex",
            providerId: null,
            model: "gpt-5.3-codex",
            reasoningEffort: "medium",
            title: "Dove 会话",
            status: "idle",
            isArchived: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
      activeSessionId: "s-1",
    });

    render(<Sidebar />);

    // Right-click the project to open the same actions as the ellipsis menu.
    await user.pointer({ target: screen.getByRole("button", { name: "dove" }), keys: "[MouseRight]" });
    expect(screen.getByRole("button", { name: "dove" })).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(useWorkspaceStore.getState().pinnedWorkspaceIds).toEqual(["ws-2"]);

    // Rename "dove" -> "dove-app"
    await user.click(screen.getByRole("button", { name: "项目操作 dove" }));
    await user.click(screen.getByRole("menuitem", { name: "编辑" }));
    const nameInput = screen.getByRole("textbox", { name: "项目名称" });
    await user.clear(nameInput);
    await user.type(nameInput, "dove-app");
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(renameWs).toHaveBeenCalledWith("ws-2", "dove-app");
    expect(screen.getByRole("button", { name: "dove-app" })).toBeInTheDocument();

    // Archive all chats in "dove-app"
    await user.click(screen.getByRole("button", { name: "项目操作 dove-app" }));
    await user.click(screen.getByRole("menuitem", { name: "归档聊天" }));
    await user.click(screen.getByRole("button", { name: "归档聊天" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(archiveSess).toHaveBeenCalledWith("s-2", true);
    expect(screen.queryByRole("button", { name: "Dove 会话" })).not.toBeInTheDocument();

    // Create a new session directly inside "dove-app" via project compose button
    await user.click(screen.getByRole("button", { name: "在 dove-app 中新开对话" }));
    await waitFor(() => expect(createSess).toHaveBeenCalledWith({ workspaceId: "ws-2", providerId: null, model: undefined }));
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("ws-2");
    expect(useSessionStore.getState().activeSessionId).toBe("s-dove-new");

    // Remove "dove-app" via confirmation dialog
    await user.click(screen.getByRole("button", { name: "项目操作 dove-app" }));
    await user.click(screen.getByRole("menuitem", { name: "移除项目" }));
    await user.click(screen.getByRole("button", { name: "移除项目" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(removeWs).toHaveBeenCalledWith("ws-2");
    expect(screen.queryByRole("button", { name: "dove-app" })).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe("ws-1");
  });

  it("pins WeChat bot-bound sessions to the top of their project's session list", () => {
    const sessions = Array.from({ length: 7 }, (_, idx) => ({
      id: `s-${idx + 1}`,
      workspaceId: "ws-1",
      nativeSessionId: null,
      agentType: "codex" as const,
      providerId: null,
      model: null,
      reasoningEffort: "medium",
      title: `会话 #${idx + 1}`,
      status: "idle" as const,
      isArchived: false,
      createdAt: 100 - idx,
      updatedAt: 100 - idx,
    }));
    useSessionStore.setState({
      sessionsByWorkspace: { "ws-1": sessions },
      activeSessionId: "s-1",
    });
    useBotStore.setState({
      bindings: [
        {
          id: "bind-1",
          channelId: "wechat-default",
          peerId: "owner@im.wechat",
          workspaceId: "ws-1",
          sessionId: "s-7",
          contextToken: "ctx-1",
          contextUpdatedAt: 1,
          lastReplyCache: null,
          updatedAt: 1,
        },
      ],
    });

    render(<Sidebar />);

    const sessionRows = Array.from(
      document.querySelectorAll("[data-session-index] button"),
    ).map((el) => el.textContent?.trim());

    expect(sessionRows[0]).toBe("会话 #7");
    expect(sessionRows).toHaveLength(5);
    expect(sessionRows).not.toContain("会话 #5");

    useBotStore.setState({ bindings: [] });
  });
});
