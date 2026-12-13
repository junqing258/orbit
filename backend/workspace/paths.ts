import fs from "node:fs";
import path from "node:path";

export function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function resolveMessageFile(
  rawPath: string,
  root: string | null,
  home: string,
): string {
  if (rawPath.trim().length === 0 || /\p{Cc}/u.test(rawPath)) {
    throw new Error("文件路径无效");
  }
  let resolved: string;
  if (rawPath.startsWith("~/")) {
    resolved = path.join(home, rawPath.slice(2));
  } else if (path.isAbsolute(rawPath)) {
    resolved = rawPath;
  } else {
    if (!root) throw new Error("请先选择文件所属项目");
    resolved = path.join(root, rawPath);
  }
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    throw new Error(
      `无法访问文件「${resolved}」：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function vscodeApplicationPath(home: string): string {
  if (process.platform === "darwin") {
    const global = "/Applications/Visual Studio Code.app";
    const personal = path.join(home, "Applications", "Visual Studio Code.app");
    if (fs.existsSync(global)) return global;
    if (fs.existsSync(personal)) return personal;
    throw new Error("未找到 VS Code，请先安装，或通过「打开方式」选择应用");
  }
  return "code";
}

const MAX_TEXT_BYTES = 10 * 1024 * 1024;

export function readFileText(target: string): string {
  const stat = fs.statSync(target);
  if (!stat.isFile()) {
    throw new Error("请选择文本文件，文件夹无法复制内容");
  }
  if (stat.size > MAX_TEXT_BYTES) {
    throw new Error("文件超过 10 MB，无法复制内容");
  }
  const bytes = fs.readFileSync(target);
  if (bytes.length > MAX_TEXT_BYTES) {
    throw new Error("文件超过 10 MB，无法复制内容");
  }
  if (bytes.includes(0)) {
    throw new Error("仅支持复制文本文件内容");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("仅支持复制 UTF-8 文本文件内容");
  }
}

export function copyFileTo(source: string, destination: string): void {
  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.statSync(source);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  if (!sourceStat.isFile()) {
    throw new Error("仅支持将文件另存为");
  }
  try {
    const sourceCanonical = fs.realpathSync.native(source);
    const destinationCanonical = fs.realpathSync.native(destination);
    if (sourceCanonical === destinationCanonical) {
      throw new Error("请选择与原文件不同的保存位置");
    }
    if (
      process.platform !== "win32" &&
      sourceStat.dev === fs.statSync(destination).dev &&
      sourceStat.ino === fs.statSync(destination).ino
    ) {
      throw new Error("请选择与原文件不同的保存位置");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "请选择与原文件不同的保存位置"
    ) {
      throw error;
    }
    // A non-existent destination is normal; canonicalize failures are ignored.
  }
  fs.copyFileSync(source, destination);
}

export function resolveInputPath(
  rawPath: string,
  workspaceRoot: string | null,
  home: string,
): string {
  return resolveMessageFile(rawPath, workspaceRoot, home);
}
