import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ipc } from "@/lib/ipc/client";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { MarkdownMessage } from "./MarkdownMessage";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

describe("clickable message links", () => {
  beforeEach(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useWorkspaceStore.setState({ activeWorkspaceId: "ws-1" });
    vi.mocked(openUrl).mockResolvedValue();
  });
  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.restoreAllMocks();
    vi.clearAllMocks();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("opens Markdown and bare web links in the default browser", async () => {
    render(<MarkdownMessage text={"[报告](https://example.com/report) https://example.com/shop"} />);
    fireEvent.click(screen.getByRole("link", { name: "报告" }));
    fireEvent.click(screen.getByRole("link", { name: "https://example.com/shop" }));
    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(2));
    expect(openUrl).toHaveBeenCalledWith("https://example.com/report");
    expect(openUrl).toHaveBeenCalledWith("https://example.com/shop");
  });

  it("opens linked, bare and inline-code file paths without linking fenced code", async () => {
    const open = vi.spyOn(ipc, "fileOpen").mockResolvedValue();
    const { container } = render(<MarkdownMessage text={'[报告](<docs/My Report.pdf>)\n\n文件：/tmp/报告.pdf，入口 `src/App.tsx:12` 和 README.md。\n\n```sh\ncat /tmp/keep.txt\n```'} />);
    fireEvent.click(screen.getByRole("link", { name: "报告" }));
    fireEvent.click(screen.getByRole("link", { name: "/tmp/报告.pdf" }));
    fireEvent.click(screen.getByRole("link", { name: "src/App.tsx:12" }));
    fireEvent.click(screen.getByRole("link", { name: "README.md" }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(4));
    expect(open).toHaveBeenCalledWith("docs/My Report.pdf", "ws-1");
    expect(open).toHaveBeenCalledWith("/tmp/报告.pdf", "ws-1");
    expect(open).toHaveBeenCalledWith("src/App.tsx", "ws-1");
    expect(container.querySelector("pre a")).toBeNull();
  });

  it("supports file URLs and keeps nested Markdown links as a single anchor", async () => {
    const open = vi.spyOn(ipc, "fileOpen").mockResolvedValue();
    const { container } = render(<MarkdownMessage text={'[`src/App.tsx`](src/App.tsx#L12) [本地报告](file:///tmp/report.pdf)'} />);
    expect(container.querySelector("a a")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "本地报告" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("/tmp/report.pdf", "ws-1"));
  });

  it("shows opener failures in floating tips outside the message body", async () => {
    vi.spyOn(ipc, "fileOpen").mockRejectedValue(new Error("文件不存在"));
    const { container } = render(<MarkdownMessage text="`/tmp/missing.pdf`" />);
    fireEvent.click(screen.getByRole("link", { name: "/tmp/missing.pdf" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("文件不存在");
    expect(screen.getByRole("tooltip")).toContainElement(screen.getByRole("alert"));
    expect(container.querySelector(".orbit-markdown")).not.toContainElement(screen.getByRole("tooltip"));
    expect(container.querySelector(".orbit-markdown")).toHaveTextContent(/^\/tmp\/missing\.pdf$/);
    fireEvent.keyDown(screen.getByRole("tooltip"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  });

  it("shows hover and keyboard hints without changing message text or taking focus", async () => {
    const { container } = render(<MarkdownMessage text="`/tmp/report.pdf`" />);
    const link = screen.getByRole("link", { name: "/tmp/report.pdf" });
    fireEvent.mouseEnter(link);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("点击打开文件或文件夹：/tmp/report.pdf");
    expect(link).not.toHaveAttribute("title");
    expect(container.querySelector(".orbit-markdown")).toHaveTextContent(/^\/tmp\/report\.pdf$/);
    fireEvent.mouseLeave(link);
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    fireEvent.focus(link);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    fireEvent.blur(link);
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  });

  it("keeps unsupported protocols inert", () => {
    render(<MarkdownMessage text="[危险链接](javascript:alert) [嵌入内容](data:text/html,test)" />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("offers only browser and copy actions for a web link", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = render(<MarkdownMessage text="[网页报告](https://example.com/report)" />);
    const link = screen.getByRole("link", { name: "网页报告" });
    fireEvent.contextMenu(link, { clientX: 40, clientY: 40, button: 2 });
    expect(await screen.findByRole("menuitem", { name: "默认浏览器打开" })).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "复制链接" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://example.com/report"));
    expect(await screen.findByRole("status")).toHaveTextContent("已复制链接");
    expect(container.querySelector(".orbit-markdown")).toHaveTextContent(/^网页报告$/);
    fireEvent.contextMenu(link, { clientX: 40, clientY: 40, button: 2 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "默认浏览器打开" }));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://example.com/report"));
  });

  it("offers file actions and copies the resolved absolute path", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const action = vi.spyOn(ipc, "fileAction").mockResolvedValue("/project/docs/方案.md");
    render(<MarkdownMessage text="`docs/方案.md`" />);
    fireEvent.contextMenu(screen.getByRole("link"), { clientX: 40, clientY: 40, button: 2 });
    for (const name of ["打开文件", "在 VS Code 中打开", "打开方式", "另存为…", "复制路径", "复制文件内容"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("docs/方案.md", "ws-1", "resolve_path"));
    expect(writeText).toHaveBeenCalledWith("/project/docs/方案.md");
  });

  it.each([
    ["在 VS Code 中打开", "vscode"],
    ["另存为…", "save_as"],
    ["复制文件内容", "read_text"],
    ["在文件管理器中显示", "reveal"],
  ] as const)("dispatches %s to the file action and keeps errors in tips", async (name, expected) => {
    const action = vi.spyOn(ipc, "fileAction").mockRejectedValue(new Error("操作不可用"));
    const { container } = render(<MarkdownMessage text="`docs/方案.md`" />);
    fireEvent.contextMenu(screen.getByRole("link"), { clientX: 40, clientY: 40, button: 2 });
    fireEvent.click(await screen.findByRole("menuitem", { name }));
    await waitFor(() => expect(action).toHaveBeenCalledWith("docs/方案.md", "ws-1", expected));
    expect(await screen.findByRole("alert")).toHaveTextContent("操作不可用");
    expect(container.querySelector(".orbit-markdown")).toHaveTextContent(/^docs\/方案.md$/);
  });

  it("publishes local html file links to LAN and copies the returned URL", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const publish = vi.spyOn(ipc, "staticSitePublishPath").mockResolvedValue({
      slug: "demo-a1b2c3",
      name: "demo-a1b2c3",
      kind: "directory",
      url: "http://192.168.1.25:18420/demo-a1b2c3/",
      entryPath: "demo-a1b2c3/index.html",
      fullPath: "/tmp/sites/demo-a1b2c3",
      updatedAt: 1700000000000,
      sizeBytes: 1024,
    });
    vi.spyOn(ipc, "staticServerStatus").mockResolvedValue({
      enabled: true,
      running: true,
      bindLan: true,
      bindAddress: "0.0.0.0:18420",
      port: 18420,
      advertisedHost: "192.168.1.25",
      baseUrl: "http://192.168.1.25:18420",
      lanAvailable: true,
      candidates: [],
      rootDir: "/tmp/sites",
      autoInjectPrompt: true,
      lastError: null,
    });
    vi.spyOn(ipc, "staticSiteList").mockResolvedValue([]);

    render(<MarkdownMessage text="`reports/demo.html`" />);
    fireEvent.contextMenu(screen.getByRole("link"), { clientX: 40, clientY: 40, button: 2 });
    const menuItem = await screen.findByRole("menuitem", { name: "发布到局域网并复制网址" });
    fireEvent.click(menuItem);

    await waitFor(() => expect(publish).toHaveBeenCalledWith("reports/demo.html", "ws-1"));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("http://192.168.1.25:18420/demo-a1b2c3/"),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已发布到局域网并复制网址：http://192.168.1.25:18420/demo-a1b2c3/",
    );
  });
});


describe("Electron native links", () => {
  beforeEach(() => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    useWorkspaceStore.setState({ activeWorkspaceId: "ws-1" });
    window.orbitDesktopNative = {
      pickDirectory: vi.fn(async () => null),
      pickFiles: vi.fn(async () => []),
      openExternal: vi.fn(async () => {}),
      fileAction: vi.fn(async () => null),
      getPathForFile: vi.fn(() => ""),
    };
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "orbitDesktopNative");
  });

  it("routes web and file links through the native bridge and leaves anchors in place", async () => {
    const native = window.orbitDesktopNative!;
    render(
      <MarkdownMessage text="[报告](https://example.com/report) [本地报告](</tmp/报告 文件.pdf>) [锚点](#section)" />,
    );
    fireEvent.click(screen.getByRole("link", { name: "报告" }));
    await waitFor(() =>
      expect(native.openExternal).toHaveBeenCalledWith(
        "https://example.com/report",
      ),
    );
    fireEvent.click(screen.getByRole("link", { name: "本地报告" }));
    await waitFor(() =>
      expect(native.fileAction).toHaveBeenCalledWith({
        path: "/tmp/报告 文件.pdf",
        workspaceId: "ws-1",
        action: "open",
      }),
    );
    fireEvent.click(screen.getByRole("link", { name: "锚点" }));
    expect(native.openExternal).toHaveBeenCalledTimes(1);
    expect(native.fileAction).toHaveBeenCalledTimes(1);
  });
});
