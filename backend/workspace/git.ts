import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { structuredPatch } from "diff";

import type {
  DiffHunk,
  DiffLine,
  StructuredFileDiff,
  WorkingTreeEntry,
} from "../types";

export function hashText(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export interface TaskBaseline {
  fileHashes: Map<string, string>;
  fileContents: Map<string, string>;
}

export async function snapshotTaskBaseline(
  root: string,
  relPaths: string[],
): Promise<TaskBaseline> {
  const fileHashes = new Map<string, string>();
  const fileContents = new Map<string, string>();
  for (const relPath of relPaths) {
    const full = path.join(root, relPath);
    try {
      const stat = await fs.stat(full);
      if (!stat.isFile()) continue;
      const content = await fs.readFile(full, "utf8");
      fileHashes.set(relPath, hashText(content));
      fileContents.set(relPath, content);
    } catch {
      // Missing or unreadable files are simply not part of the baseline.
    }
  }
  return { fileHashes, fileContents };
}

/** Computes a structured unified diff with 3 lines of context. */
export function computeStructuredDiff(
  relPath: string,
  oldText: string,
  newText: string,
): StructuredFileDiff {
  const patch = structuredPatch(
    relPath,
    relPath,
    oldText,
    newText,
    "",
    "",
    { context: 3 },
  );
  let additions = 0;
  let deletions = 0;
  const hunks: DiffHunk[] = [];
  for (const hunk of patch.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: DiffLine[] = [];
    for (const raw of hunk.lines) {
      const prefix = raw[0];
      if (prefix === "\\") continue;
      let content = raw.slice(1);
      // The Rust implementation keeps the line terminator in each content
      // string; the UI renders it with `white-space: pre`.
      if (!content.endsWith("\n")) content += "\n";
      if (prefix === "+") {
        additions += 1;
        lines.push({ kind: "add", oldLine: null, newLine, content });
        newLine += 1;
      } else if (prefix === "-") {
        deletions += 1;
        lines.push({ kind: "delete", oldLine, newLine: null, content });
        oldLine += 1;
      } else {
        lines.push({
          kind: "context",
          oldLine,
          newLine,
          content,
        });
        oldLine += 1;
        newLine += 1;
      }
    }
    hunks.push({
      header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      lines,
    });
  }
  return {
    relPath,
    changeType:
      oldText.length === 0 && newText.length > 0
        ? "added"
        : oldText.length > 0 && newText.length === 0
          ? "deleted"
          : "modified",
    additions,
    deletions,
    hunks,
  };
}

function runGit(
  args: string[],
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export async function listGitStatus(root: string): Promise<WorkingTreeEntry[]> {
  const outcome = await runGit(["-C", root, "status", "--porcelain"]);
  if (outcome.code !== 0) {
    throw new Error(`git error: git status failed: ${outcome.stderr.trim()}`);
  }
  const entries: WorkingTreeEntry[] = [];
  for (const line of outcome.stdout.split("\n")) {
    if (line.length < 4) continue;
    entries.push({
      statusCode: line.slice(0, 2).trim(),
      relPath: line.slice(3).trim(),
    });
  }
  return entries;
}

export async function gitShowHeadFile(root: string, relPath: string): Promise<string> {
  const outcome = await runGit(["-C", root, "show", `HEAD:${relPath}`]);
  if (outcome.code !== 0) return "";
  return outcome.stdout;
}

export async function workspaceGitBranch(root: string): Promise<string | null> {
  const symbolic = await runGit([
    "-C",
    root,
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  if (symbolic.code === 0) {
    return symbolic.stdout.trim();
  }
  const detached = await runGit(["-C", root, "rev-parse", "--short", "HEAD"]);
  return detached.code === 0 ? `${detached.stdout.trim()} (detached)` : null;
}

export async function readFileTextOrDefault(
  filePath: string,
  fallback: string,
): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return fallback;
  }
}
