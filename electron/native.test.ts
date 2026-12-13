import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  createNativeAdapter,
  normalizeExternalUrl,
  setDialogResultsProvider,
} from "./native";

function createAdapter(overrides: Partial<Parameters<typeof createNativeAdapter>[0]> = {}) {
  const rpc = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "file_action" && args.action === "resolve_path") {
      return args.path as string;
    }
    if (cmd === "file_action" && args.action === "vscode") {
      return "/Applications/Visual Studio Code.app";
    }
    if (cmd === "file_copy") return true;
    return null;
  });
  const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] }));
  const showSaveDialog = vi.fn(async () => ({ canceled: true, filePath: "" }));
  const openPath = vi.fn(async () => "");
  const showItemInFolder = vi.fn();
  const openExternal = vi.fn(async () => {});
  const openWithApplication = vi.fn(async () => {});
  const adapter = createNativeAdapter({
    rpc,
    showOpenDialog,
    showSaveDialog,
    openPath,
    showItemInFolder,
    openExternal,
    openWithApplication,
    ...overrides,
  });
  return {
    adapter,
    rpc,
    showOpenDialog,
    showSaveDialog,
    openPath,
    showItemInFolder,
    openExternal,
    openWithApplication,
  };
}

describe("native dialogs", () => {
  it("treats cancelled dialogs as null/empty without side effects", async () => {
    setDialogResultsProvider(() => null);
    const deps = createAdapter();

    await expect(deps.adapter.pickDirectory()).resolves.toBeNull();
    await expect(deps.adapter.pickFiles()).resolves.toEqual([]);

    await deps.adapter.fileAction({
      path: "docs/report.pdf",
      workspaceId: "ws-1",
      action: "save_as",
    });
    expect(deps.showSaveDialog).toHaveBeenCalled();
    expect(deps.rpc).not.toHaveBeenCalledWith(
      "file_copy",
      expect.anything(),
    );
  });

  it("injects empty dialog results in tests", async () => {
    setDialogResultsProvider(() => ({ directory: null, files: [], savePath: null, application: null }));
    const deps = createAdapter();
    await expect(deps.adapter.pickDirectory()).resolves.toBeNull();
    await expect(deps.adapter.pickFiles()).resolves.toEqual([]);
    expect(deps.showOpenDialog).not.toHaveBeenCalled();
  });

  it("returns the selected directory and multiple files", async () => {
    setDialogResultsProvider(() => ({
      directory: "/tmp/项目 目录",
      files: ["/tmp/中文 文件.txt", "/tmp/-leading-dash.md"],
    }));
    const deps = createAdapter();
    await expect(deps.adapter.pickDirectory()).resolves.toBe("/tmp/项目 目录");
    await expect(deps.adapter.pickFiles()).resolves.toEqual([
      "/tmp/中文 文件.txt",
      "/tmp/-leading-dash.md",
    ]);
  });
});

describe("native file actions", () => {
  it("opens daemon-resolved paths with spaces, Chinese and leading dashes", async () => {
    setDialogResultsProvider(() => null);
    const weird = "/tmp/中文 文件 -leading-dash.txt";
    const deps = createAdapter({
      rpc: vi.fn(async (cmd: string) => {
        if (cmd === "file_action") return weird;
        return true;
      }),
    });
    await deps.adapter.fileAction({
      path: weird,
      workspaceId: null,
      action: "open",
    });
    expect(deps.openPath).toHaveBeenCalledWith(weird);
  });

  it("reveals the resolved path", async () => {
    const deps = createAdapter();
    await deps.adapter.fileAction({
      path: "src/App.tsx",
      workspaceId: "ws-1",
      action: "reveal",
    });
    expect(deps.showItemInFolder).toHaveBeenCalledWith("src/App.tsx");
  });

  it("uses the VS Code application path returned by the daemon", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-native-test-"));
    const vscode = path.join(directory, "Visual Studio Code.app");
    fs.mkdirSync(vscode);
    const rpc = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "file_action" && args.action === "resolve_path") {
        return args.path;
      }
      if (cmd === "file_action" && args.action === "vscode") return vscode;
      return null;
    });
    const deps = createAdapter({ rpc });
    try {
      await deps.adapter.fileAction({
        path: "src/App.tsx",
        workspaceId: "ws-1",
        action: "vscode",
      });
      expect(deps.openWithApplication).toHaveBeenCalledWith(vscode, "src/App.tsx");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("saves through file_copy only after a destination is chosen", async () => {
    setDialogResultsProvider(() => ({ savePath: "/tmp/副本 文件.txt" }));
    const deps = createAdapter();
    await deps.adapter.fileAction({
      path: "docs/report.txt",
      workspaceId: "ws-1",
      action: "save_as",
    });
    expect(deps.rpc).toHaveBeenCalledWith("file_copy", {
      path: "docs/report.txt",
      workspaceId: "ws-1",
      destinationPath: "/tmp/副本 文件.txt",
    });
  });

  it("does nothing when the choose-app dialog is cancelled", async () => {
    setDialogResultsProvider(() => ({ application: null }));
    const deps = createAdapter();
    await expect(
      deps.adapter.fileAction({
        path: "src/App.tsx",
        workspaceId: null,
        action: "choose_app",
      }),
    ).resolves.toBeNull();
    expect(deps.openWithApplication).not.toHaveBeenCalled();
  });

  it("rejects invalid application targets and file inputs", async () => {
    setDialogResultsProvider(() => ({ application: "/tmp/not-an-app" }));
    const deps = createAdapter();
    await expect(
      deps.adapter.fileAction({
        path: "src/App.tsx",
        workspaceId: null,
        action: "choose_app",
      }),
    ).rejects.toThrow(".app");

    await expect(
      deps.adapter.fileAction({
        path: "  ",
        workspaceId: null,
        action: "open",
      }),
    ).rejects.toThrow("文件路径不能为空");
  });
});

describe("native external links", () => {
  it("only opens http(s) URLs", async () => {
    const deps = createAdapter();
    await deps.adapter.openExternal("https://example.com/report");
    expect(deps.openExternal).toHaveBeenCalledWith("https://example.com/report");
    await expect(deps.adapter.openExternal("file:///tmp/secret")).rejects.toThrow(
      "HTTP(S)",
    );
    await expect(deps.adapter.openExternal("javascript:alert(1)")).rejects.toThrow(
      "HTTP(S)",
    );
  });

  it("normalizes and rejects non-http schemes at the IPC boundary", () => {
    expect(normalizeExternalUrl("http://example.com/a")).toBe(
      "http://example.com/a",
    );
    expect(() => normalizeExternalUrl("ftp://example.com")).toThrow("HTTP(S)");
    expect(() => normalizeExternalUrl("not a url")).toThrow("外部链接");
  });
});
