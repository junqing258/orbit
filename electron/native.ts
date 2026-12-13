import {
  dialog,
  shell,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
} from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import type {
  FileActionInput,
  NativeDesktop,
} from "../src/lib/ipc/desktop-contract";

export interface DialogResults {
  directory?: string | null;
  files?: string[];
  savePath?: string | null;
  application?: string | null;
}

type Rpc = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

export interface NativeAdapterDependencies {
  rpc: Rpc;
  showOpenDialog?: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>;
  showSaveDialog?: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
  openPath?: (target: string) => Promise<string>;
  showItemInFolder?: (target: string) => void;
  openExternal?: (url: string) => Promise<void>;
  openWithApplication?: (application: string, filePath: string) => Promise<void>;
}

let dialogResultsProvider: () => DialogResults | null = () => null;

/** Test-only injection of native dialog results. */
export function setDialogResultsProvider(provider: () => DialogResults | null): void {
  dialogResultsProvider = provider;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function assertApplicationPath(application: string): void {
  const normalized = application.trim();
  if (!normalized || !path.isAbsolute(normalized)) {
    throw new Error("目标应用路径无效");
  }
  if (process.platform === "darwin" && !normalized.toLowerCase().endsWith(".app")) {
    throw new Error("目标应用必须是一个 .app");
  }
  if (!existsSync(normalized)) {
    throw new Error(`目标应用不存在：${normalized}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createNativeAdapter(
  dependencies: NativeAdapterDependencies,
): NativeDesktop {
  const showOpenDialog = dependencies.showOpenDialog ?? ((options) => dialog.showOpenDialog(options));
  const showSaveDialog = dependencies.showSaveDialog ?? ((options) => dialog.showSaveDialog(options));
  const openPath = dependencies.openPath ?? ((target) => shell.openPath(target));
  const showItemInFolder = dependencies.showItemInFolder ?? ((target) => shell.showItemInFolder(target));
  const openExternal =
    dependencies.openExternal ?? ((url) => shell.openExternal(url));
  const openWithApplication =
    dependencies.openWithApplication ?? defaultOpenWithApplication;

  async function resolvePath(
    filePath: string,
    workspaceId: string | null,
  ): Promise<string> {
    const resolved = await dependencies.rpc("file_action", {
      path: filePath,
      workspaceId,
      action: "resolve_path",
    });
    if (typeof resolved !== "string" || !resolved) {
      throw new Error("无法解析文件路径");
    }
    return resolved;
  }

  const native: NativeDesktop = {
    async pickDirectory() {
      const injected = dialogResultsProvider();
      if (injected) return injected.directory ?? null;
      const result = await showOpenDialog({
        title: "选择本地项目目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0] ?? null;
    },

    async pickFiles() {
      const injected = dialogResultsProvider();
      if (injected) return injected.files ?? [];
      const result = await showOpenDialog({
        title: "添加文件附件",
        properties: ["openFile", "multiSelections"],
      });
      if (result.canceled) return [];
      return result.filePaths;
    },

    async openExternal(url) {
      if (!isHttpUrl(url)) throw new Error("只允许打开 HTTP(S) 外部链接");
      await openExternal(url);
    },

    async fileAction(input: FileActionInput) {
      validateFileAction(input);
      const resolved = await resolvePath(input.path, input.workspaceId);
      switch (input.action) {
        case "open": {
          const failure = await openPath(resolved);
          if (failure) throw new Error(`无法打开文件：${failure}`);
          return null;
        }
        case "reveal":
          showItemInFolder(resolved);
          return null;
        case "vscode": {
          const application = await dependencies.rpc("file_action", {
            path: input.path,
            workspaceId: input.workspaceId,
            action: "vscode",
          });
          if (typeof application !== "string" || !application) {
            throw new Error("未找到 VS Code");
          }
          assertApplicationPath(application);
          await openWithApplication(application, resolved);
          return null;
        }
        case "choose_app": {
          const injected = dialogResultsProvider();
          let application: string | null;
          if (injected) {
            application = injected.application ?? null;
          } else {
            const result = await showOpenDialog({
              title: "选择打开此文件的应用",
              properties: ["openFile"],
              defaultPath: "/Applications",
              filters: [{ name: "应用程序", extensions: ["app"] }],
            });
            application =
              result.canceled ? null : result.filePaths[0] ?? null;
          }
          if (!application) return null;
          assertApplicationPath(application);
          await openWithApplication(application, resolved);
          return null;
        }
        case "save_as": {
          const injected = dialogResultsProvider();
          let destination: string | null;
          if (injected) {
            destination = injected.savePath ?? null;
          } else {
            const result = await showSaveDialog({
              title: "文件另存为",
              defaultPath: resolved,
            });
            destination = result.canceled ? null : result.filePath ?? null;
          }
          if (!destination) return null;
          const copied = await dependencies.rpc("file_copy", {
            path: input.path,
            workspaceId: input.workspaceId,
            destinationPath: destination,
          });
          if (copied === false) throw new Error("复制文件失败");
          return destination;
        }
        default:
          throw new Error(`不支持的文件操作：${String(input.action)}`);
      }
    },

    getPathForFile(file: File): string {
      // Filled in by the preload bridge via `webUtils.getPathForFile`.
      void file;
      return "";
    },
  };

  return native;
}

function validateFileAction(input: FileActionInput): void {
  if (!input || typeof input !== "object") throw new Error("文件操作参数无效");
  if (typeof input.path !== "string" || !input.path.trim()) {
    throw new Error("文件路径不能为空");
  }
  if (
    input.workspaceId !== null &&
    typeof input.workspaceId !== "string"
  ) {
    throw new Error("项目标识无效");
  }
  if (
    !["open", "reveal", "vscode", "choose_app", "save_as"].includes(input.action)
  ) {
    throw new Error(`不支持的文件操作：${String(input.action)}`);
  }
}

function defaultOpenWithApplication(
  application: string,
  filePath: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("open", ["-a", application, filePath], {
      stdio: "ignore",
    });
    child.on("error", (error) => reject(error));
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`无法使用 ${application} 打开文件（退出码 ${code}）`));
    });
  });
}

export function normalizeExternalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("只允许打开 HTTP(S) 外部链接");
    }
    return parsed.toString();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("只允许")) throw error;
    throw new Error(`无法解析外部链接：${errorMessage(error)}`);
  }
}
