import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

const MAX_BYTES = 64 * 1024;
const PAGE_SIZE = 100;

async function resolveProjectPath(root: string, relative: string): Promise<string> {
  if (path.isAbsolute(relative) || relative.includes("\0")) throw new Error("必须使用项目相对路径");
  const parts = relative.split(/[\\/]/u).filter((part) => part && part !== ".");
  if (parts.includes("..")) throw new Error("路径不能越过项目目录");
  let current = await fs.realpath(root);
  for (const part of parts) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw new Error("不允许访问符号链接");
  }
  return current;
}

function parseOffset(value?: string): number {
  if (value === undefined) return 0;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("offset 必须是非负整数");
  return Number(value);
}

export async function listProjectDirectory(root: string, relative: string, offset?: string) {
  const entries = await fs.readdir(await resolveProjectPath(root, relative), { withFileTypes: true });
  const visible = entries.filter((entry) => entry.isFile() || entry.isDirectory()).sort ( (a, b) => a.name.localeCompare(b.name));
  const start = parseOffset(offset);
  return { entries: visible.slice(start, start + PAGE_SIZE).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" })), nextOffset: start + PAGE_SIZE < visible.length ? start + PAGE_SIZE : null };
}

export async function readProjectFile(root: string, relative: string, offset?: string) {
  const target = await resolveProjectPath(root, relative);
  const start = parseOffset(offset);
  const file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("只能读取普通文件");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    const data = buffer.subarray(0, Math.min(bytesRead, MAX_BYTES));
    if (data.includes(0)) return { binary: true, content: null, nextOffset: null };
    let length = data.length;
    let content: string | null = null;
    for (let trim = 0; trim <= (bytesRead > MAX_BYTES ? 3 : 0) && length >= 0; trim++, length--) {
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length)); break; } catch { /* incomplete UTF-8 boundary */ }
    }
    if (content === null) return { binary: true, content: null, nextOffset: null };
    const next = start + length;
    return { binary: false, content, nextOffset: next < stat.size ? next : null };
  } finally { await file.close(); }
}

export async function searchProjectText(root: string, query: string, offset?: string) {
  if (!query.trim()) throw new Error("搜索内容不能为空");
  const files: string[] = [];
  const pending = [""];
  let visited = 0;
  while (pending.length && visited < 1000 && files.length < 5000) {
    const directory = pending.shift()!;
    const entries = await fs.readdir(await resolveProjectPath(root, directory || "."), { withFileTypes: true });
    visited++;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(relative);
      else if (entry.isFile()) files.push(relative);
      if (files.length >= 5000) break;
    }
  }
  const start = parseOffset(offset);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  const errors: Array<{ path: string; error: string }> = [];
  const truncatedFiles: string[] = [];
  for (const relative of files.slice(start, start + 100)) {
    try {
      const file = await readProjectFile(root, relative);
      if (file.content === null) continue;
      if (file.nextOffset !== null) truncatedFiles.push(relative);
      file.content.split("\n").forEach((line, index) => {
        if (line.includes(query) && matches.length < 100) matches.push({ path: relative, line: index + 1, text: line.slice(0, 500) });
      });
    } catch (error) { errors.push({ path: relative, error: error instanceof Error ? error.message : String(error) }); }
  }
  return { matches, errors, truncatedFiles, nextOffset: start + 100 < files.length ? start + 100 : null, truncated: pending.length > 0 || files.length >= 5000 || matches.length >= 100, maxBytesPerFile: MAX_BYTES };
}
