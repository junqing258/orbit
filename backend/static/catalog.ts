import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";

import type { StaticSiteEntry } from "../types";
import { defaultOrbitDataDir, uniqueTempPath, uuid } from "../util";

const MAX_DEPTH = 6;
const MAX_FILES = 500;

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function defaultSitesDir(): string {
  const target = path.join(defaultOrbitDataDir(), "sites");
  fs.mkdirSync(target, { recursive: true });
  return target;
}

function fileMtimeMs(stat: fs.Stats): number {
  return Math.floor(stat.mtimeMs);
}

function dirStats(
  directory: string,
  depth: number,
  counter: { files: number },
): { size: number; updatedAt: number } {
  if (depth > MAX_DEPTH || counter.files >= MAX_FILES) {
    return { size: 0, updatedAt: 0 };
  }
  let size = 0;
  let latest = 0;
  try {
    latest = fileMtimeMs(fs.statSync(directory));
  } catch {
    latest = 0;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return { size, updatedAt: latest };
  }
  for (const entry of entries) {
    if (counter.files >= MAX_FILES) break;
    if (entry.name.startsWith(".")) continue;
    const full = path.join(directory, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    latest = Math.max(latest, fileMtimeMs(stat));
    if (stat.isFile()) {
      counter.files += 1;
      size += stat.size;
    } else if (stat.isDirectory()) {
      const child = dirStats(full, depth + 1, counter);
      size += child.size;
      latest = Math.max(latest, child.updatedAt);
    }
  }
  return { size, updatedAt: latest };
}

function findDirectoryEntryHtml(directory: string): string | null {
  for (const candidate of ["index.html", "index.htm"]) {
    if (fsExists(path.join(directory, candidate))) return candidate;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  const htmlFiles = entries
    .filter((entry) => !entry.name.startsWith("."))
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const extension = path.extname(entry.name).toLowerCase();
      return extension === ".html" || extension === ".htm";
    })
    .map((entry) => entry.name)
    .sort();
  return htmlFiles[0] ?? null;
}

function fsExists(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function listSites(rootDir: string, baseUrl: string): StaticSiteEntry[] {
  if (!fs.existsSync(rootDir)) return [];
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const sites: StaticSiteEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(rootDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const entryHtml = findDirectoryEntryHtml(full);
      if (!entryHtml) continue;
      const stats = dirStats(full, 0, { files: 0 });
      const encodedSlug = encodeSegment(entry.name);
      const url =
        entryHtml === "index.html" || entryHtml === "index.htm"
          ? `${trimmedBase}/${encodedSlug}/`
          : `${trimmedBase}/${encodedSlug}/${encodeSegment(entryHtml)}`;
      sites.push({
        slug: entry.name,
        name: entry.name,
        kind: "directory",
        url,
        entryPath: `${entry.name}/${entryHtml}`,
        fullPath: full,
        updatedAt: stats.updatedAt,
        sizeBytes: stats.size,
      });
    } else if (stat.isFile()) {
      const extension = path.extname(entry.name).toLowerCase();
      if (extension !== ".html" && extension !== ".htm") continue;
      sites.push({
        slug: entry.name,
        name: entry.name,
        kind: "file",
        url: `${trimmedBase}/${encodeSegment(entry.name)}`,
        entryPath: entry.name,
        fullPath: full,
        updatedAt: fileMtimeMs(stat),
        sizeBytes: stat.size,
      });
    }
  }
  sites.sort((a, b) =>
    b.updatedAt === a.updatedAt
      ? a.slug.localeCompare(b.slug)
      : b.updatedAt - a.updatedAt,
  );
  return sites;
}

function sanitizeSlug(raw: string): string {
  let out = "";
  let previousDash = false;
  for (const ch of raw) {
    if (/[A-Za-z0-9]/.test(ch)) {
      out += ch.toLowerCase();
      previousDash = false;
    } else if (!previousDash && out.length > 0) {
      out += "-";
      previousDash = true;
    }
    if (out.length >= 40) break;
  }
  const trimmed = out.replace(/^-+|-+$/g, "");
  return trimmed.length > 0 ? trimmed : "page";
}

function copyDirFiltered(source: string, destination: string, depth: number): void {
  if (depth > 8) return;
  fs.mkdirSync(destination, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(source, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (
      entry.name.startsWith(".") ||
      entry.name === "node_modules" ||
      entry.name === "target"
    ) {
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    const sourceChild = path.join(source, entry.name);
    const destinationChild = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(sourceChild, destinationChild, depth + 1);
    } else if (entry.isFile()) {
      fs.copyFileSync(sourceChild, destinationChild);
    }
  }
}

/** Publishes a local HTML file or static directory into `rootDir`. */
export function publishLocalPath(
  rootDir: string,
  sourcePath: string,
  baseUrl: string,
): StaticSiteEntry {
  fs.mkdirSync(rootDir, { recursive: true });
  let canonicalSource: string;
  try {
    canonicalSource = fs.realpathSync.native(sourcePath);
  } catch (error) {
    throw new Error(
      `无法访问源文件「${sourcePath}」：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const canonicalRoot = fs.realpathSync.native(rootDir);

  if (
    canonicalSource.startsWith(canonicalRoot) &&
    canonicalSource !== canonicalRoot
  ) {
    const relative = path.relative(canonicalRoot, canonicalSource);
    const firstComponent = relative.split(path.sep)[0];
    if (firstComponent) {
      const existing = listSites(canonicalRoot, baseUrl).find(
        (site) => site.slug === firstComponent,
      );
      if (existing) return existing;
    }
  }

  const stem = path.basename(canonicalSource, path.extname(canonicalSource)) || "page";
  const shortId = uuid().replace(/-/g, "").slice(0, 6);
  const slug = `${sanitizeSlug(stem)}-${shortId}`;
  const destinationDir = path.join(canonicalRoot, slug);
  fs.mkdirSync(destinationDir, { recursive: true });

  const stat = fs.statSync(canonicalSource);
  if (stat.isFile()) {
    const extension = path.extname(canonicalSource).toLowerCase();
    if (extension !== ".html" && extension !== ".htm") {
      fs.rmSync(destinationDir, { recursive: true, force: true });
      throw new Error("仅支持发布 .html / .htm 文件或包含静态网页的目录");
    }
    fs.copyFileSync(canonicalSource, path.join(destinationDir, "index.html"));
  } else if (stat.isDirectory()) {
    copyDirFiltered(canonicalSource, destinationDir, 0);
    if (!findDirectoryEntryHtml(destinationDir)) {
      fs.rmSync(destinationDir, { recursive: true, force: true });
      throw new Error("所选目录内未找到 .html 页面文件");
    }
  } else {
    fs.rmSync(destinationDir, { recursive: true, force: true });
    throw new Error("不支持的文件类型");
  }

  const published = listSites(canonicalRoot, baseUrl).find(
    (site) => site.slug === slug,
  );
  if (!published) throw new Error("发布后未能索引静态站点");
  return published;
}

export function deleteSite(rootDir: string, slug: string): void {
  if (
    !slug ||
    slug.startsWith(".") ||
    slug.includes("/") ||
    slug.includes("\\") ||
    slug.includes("..")
  ) {
    throw new Error(`非法的站点名称: ${slug}`);
  }
  const canonicalRoot = fs.realpathSync.native(rootDir);
  let canonicalTarget: string;
  try {
    canonicalTarget = fs.realpathSync.native(path.join(canonicalRoot, slug));
  } catch {
    throw new Error(`站点不存在: ${slug}`);
  }
  if (
    !canonicalTarget.startsWith(canonicalRoot) ||
    canonicalTarget === canonicalRoot
  ) {
    throw new Error("拒绝越权删除路径");
  }
  const stat = fs.statSync(canonicalTarget);
  if (stat.isDirectory()) {
    fs.rmSync(canonicalTarget, { recursive: true, force: true });
  } else {
    fs.unlinkSync(canonicalTarget);
  }
}

export function clearSites(rootDir: string): number {
  if (!fs.existsSync(rootDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      fs.rmSync(full, { recursive: true, force: true });
      removed += 1;
    } else if (entry.isFile()) {
      fs.unlinkSync(full);
      removed += 1;
    }
  }
  return removed;
}

export async function publishCopy(sourcePath: string): Promise<string> {
  const target = uniqueTempPath("orbit-publish", path.extname(sourcePath));
  await fsPromises.copyFile(sourcePath, target);
  return target;
}

export const METADATA_FILENAME = ".orbit-server.json";
