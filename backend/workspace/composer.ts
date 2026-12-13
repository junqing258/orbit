import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import type { CustomSlashCommand, WorkspaceFileEntry } from "../types";
import { normalizeRelPath } from "./paths";

const MAX_WALK_FILES = 20_000;
const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  ".pytest_cache",
  ".mypy_cache",
  ".idea",
  ".gradle",
  "Pods",
]);

function isImageName(name: string): boolean {
  const lower = name.toLowerCase();
  return [
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".svg",
    ".avif",
    ".ico",
  ].some((extension) => lower.endsWith(extension));
}

function runGitLsFiles(root: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawn(
      "git",
      ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0) {
        resolve(null);
        return;
      }
      const files: string[] = [];
      for (const chunk of Buffer.concat(chunks).toString("utf8").split("\u0000")) {
        if (!chunk) continue;
        const rel = normalizeRelPath(chunk);
        if (rel && rel !== ".DS_Store" && !rel.endsWith("/.DS_Store")) {
          files.push(rel);
          if (files.length >= MAX_WALK_FILES) break;
        }
      }
      resolve(files);
    });
  });
}

async function walkWorkspaceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".DS_Store") continue;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = normalizeRelPath(path.relative(root, full));
        if (rel) {
          files.push(rel);
          if (files.length >= MAX_WALK_FILES) return files;
        }
      }
    }
  }
  return files;
}

function subsequenceScore(query: string, candidate: string): number | null {
  const qChars = [...query];
  if (qChars.length === 0) return 0;
  let qIndex = 0;
  let consecutive = 0;
  let bonus = 0;
  let previousSeparator = true;
  for (const ch of candidate) {
    if (qIndex < qChars.length && ch === qChars[qIndex]) {
      qIndex += 1;
      consecutive += 1;
      bonus += consecutive * 6;
      if (previousSeparator) bonus += 14;
    } else {
      consecutive = 0;
    }
    previousSeparator = ["/", "\\", "-", "_", ".", " "].includes(ch);
  }
  return qIndex === qChars.length ? bonus : null;
}

function scorePathMatch(
  queryLower: string,
  relPath: string,
  name: string,
  isDirectory: boolean,
): number | null {
  const slashCount = relPath.split("/").length - 1;
  const depthPenalty = slashCount * 4;
  const lengthPenalty = Math.min(relPath.length, 120) / 4;
  const directoryAdjust = isDirectory ? -6 : 0;
  if (queryLower.length === 0) {
    return 1000 - depthPenalty * 5 - lengthPenalty + directoryAdjust;
  }
  const nameLower = name.toLowerCase();
  const relLower = relPath.toLowerCase();
  if (nameLower === queryLower || relLower === queryLower) {
    return 10_000 - depthPenalty - lengthPenalty + directoryAdjust;
  }
  if (nameLower.startsWith(queryLower)) {
    return 8_000 - depthPenalty - lengthPenalty + directoryAdjust;
  }
  if (relLower.startsWith(queryLower)) {
    return 7_000 - depthPenalty - lengthPenalty + directoryAdjust;
  }
  const nameIndex = nameLower.indexOf(queryLower);
  if (nameIndex >= 0) {
    return 6_000 - nameIndex * 8 - depthPenalty - lengthPenalty + directoryAdjust;
  }
  const relIndex = relLower.indexOf(queryLower);
  if (relIndex >= 0) {
    return 4_500 - relIndex * 4 - depthPenalty - lengthPenalty + directoryAdjust;
  }
  const nameSubsequence = subsequenceScore(queryLower, nameLower);
  if (nameSubsequence !== null) {
    return 3_000 + nameSubsequence - depthPenalty - lengthPenalty + directoryAdjust;
  }
  const relSubsequence = subsequenceScore(queryLower, relLower);
  if (relSubsequence !== null) {
    return 1_500 + relSubsequence - depthPenalty - lengthPenalty + directoryAdjust;
  }
  return null;
}

export async function searchWorkspaceFilesInRoot(
  root: string,
  query: string,
  limit: number,
): Promise<WorkspaceFileEntry[]> {
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return [];
  } catch {
    return [];
  }
  const gitFiles = await runGitLsFiles(root);
  const rawFiles =
    gitFiles && gitFiles.length > 0 ? gitFiles : await walkWorkspaceFiles(root);

  const directories = new Set<string>();
  for (const rel of rawFiles) {
    let current = path.posix.dirname(rel);
    while (current && current !== ".") {
      const normalized = normalizeRelPath(current);
      if (!normalized) break;
      if (directories.has(normalized)) break;
      directories.add(normalized);
      const parent = path.posix.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  const queryLower = query.trim().replace(/^\.\//, "").toLowerCase();
  const scored: Array<{ score: number; entry: WorkspaceFileEntry }> = [];
  for (const rel of rawFiles) {
    const name = path.posix.basename(rel);
    const score = scorePathMatch(queryLower, rel, name, false);
    if (score === null) continue;
    scored.push({
      score,
      entry: {
        relPath: rel,
        fullPath: path.join(root, rel),
        name,
        kind: isImageName(name) ? "image" : "file",
      },
    });
  }
  for (const dirRel of directories) {
    const name = path.posix.basename(dirRel);
    const displayRel = `${dirRel}/`;
    const score = scorePathMatch(queryLower, displayRel, name, true);
    if (score === null) continue;
    scored.push({
      score,
      entry: {
        relPath: displayRel,
        fullPath: path.join(root, dirRel),
        name,
        kind: "directory",
      },
    });
  }
  scored.sort((a, b) =>
    b.score === a.score
      ? a.entry.relPath.localeCompare(b.entry.relPath)
      : b.score - a.score,
  );
  return scored.slice(0, limit).map((item) => item.entry);
}

function parseFrontmatter(raw: string): {
  meta: Map<string, string>;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: new Map(), body: normalized.trim() };
  }
  const rest = normalized.slice(4);
  const endIndex = rest.indexOf("\n---");
  if (endIndex < 0) {
    return { meta: new Map(), body: normalized.trim() };
  }
  const block = rest.slice(0, endIndex);
  let after = rest.slice(endIndex + 4);
  if (after.startsWith("\n")) after = after.slice(1);
  const meta = new Map<string, string>();
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf(":");
    if (separator < 0) continue;
    const key = trimmed.slice(0, separator).trim().toLowerCase();
    const value = trimmed
      .slice(separator + 1)
      .trim()
      .replace(/^["']/, "")
      .replace(/["']$/, "")
      .trim();
    if (key && value) meta.set(key, value);
  }
  return { meta, body: after.trim() };
}

async function collectPromptsFromDir(
  directory: string,
  source: string,
): Promise<CustomSlashCommand[]> {
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: CustomSlashCommand[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(directory, entry.name);
    const extension = path.extname(entry.name);
    if (!extension.toLowerCase().endsWith("md")) continue;
    const name = path.basename(entry.name, extension).trim();
    if (!name || name.startsWith(".")) continue;
    let raw: string;
    try {
      raw = await fs.readFile(full, "utf8");
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(raw);
    if (!body) continue;
    const description =
      meta.get("description") ??
      body
        .split("\n")
        .find((line) => line.trim().length > 0)
        ?.trim()
        .replace(/^#+/, "")
        .trim()
        .slice(0, 80) ??
      "自定义提示词命令";
    results.push({
      name,
      description,
      argumentHint: meta.get("argument-hint") ?? null,
      kind: "prompt",
      source,
      path: full,
      body,
    });
  }
  return results;
}

async function collectSkillsFromDir(
  directory: string,
  source: string,
): Promise<CustomSlashCommand[]> {
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: CustomSlashCommand[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillFile = path.join(directory, entry.name, "SKILL.md");
    let raw: string;
    try {
      raw = await fs.readFile(skillFile, "utf8");
    } catch {
      continue;
    }
    const { meta, body } = parseFrontmatter(raw);
    const name = (meta.get("name") ?? entry.name).trim();
    if (!name) continue;
    const description =
      meta.get("description") ??
      body
        .split("\n")
        .find((line) => line.trim().length > 0)
        ?.trim()
        .replace(/^#+/, "")
        .trim()
        .slice(0, 100) ??
      "Codex Skill";
    results.push({
      name,
      description,
      argumentHint: null,
      kind: "skill",
      source,
      path: skillFile,
      body: null,
    });
  }
  return results;
}

export async function discoverCustomSlashCommands(
  workspaceRoot: string | null,
  homeDir: string | null,
): Promise<CustomSlashCommand[]> {
  const promptSources: Array<{ directory: string; source: string }> = [];
  const skillSources: Array<{ directory: string; source: string }> = [];
  if (workspaceRoot) {
    promptSources.push({ directory: path.join(workspaceRoot, ".codex", "prompts"), source: "project_prompt" });
    skillSources.push({ directory: path.join(workspaceRoot, ".codex", "skills"), source: "project_skill" });
    skillSources.push({ directory: path.join(workspaceRoot, ".agents", "skills"), source: "project_skill" });
  }
  if (homeDir) {
    promptSources.push({ directory: path.join(homeDir, ".codex", "prompts"), source: "user_prompt" });
    skillSources.push({ directory: path.join(homeDir, ".codex", "skills"), source: "user_skill" });
    skillSources.push({ directory: path.join(homeDir, ".agents", "skills"), source: "user_skill" });
  }

  const seenPrompts = new Set<string>();
  const seenSkills = new Set<string>();
  const commands: CustomSlashCommand[] = [];
  for (const source of promptSources) {
    for (const item of await collectPromptsFromDir(source.directory, source.source)) {
      const key = item.name.toLowerCase();
      if (!seenPrompts.has(key)) {
        seenPrompts.add(key);
        commands.push(item);
      }
    }
  }
  for (const source of skillSources) {
    for (const item of await collectSkillsFromDir(source.directory, source.source)) {
      const key = item.name.toLowerCase();
      if (!seenSkills.has(key)) {
        seenSkills.add(key);
        commands.push(item);
      }
    }
  }
  commands.sort((a, b) => {
    const kind = a.kind.localeCompare(b.kind);
    return kind !== 0
      ? kind
      : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return commands;
}
