import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import {
  computeStructuredDiff,
  gitShowHeadFile,
  listGitStatus,
  snapshotTaskBaseline,
  workspaceGitBranch,
} from "./git";
import { discoverCustomSlashCommands, searchWorkspaceFilesInRoot } from "./composer";
import { copyFileTo, readFileText, resolveMessageFile } from "./paths";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("git and structured diff", () => {
  it("computes hunks and line counts", () => {
    const diff = computeStructuredDiff(
      "src/app.ts",
      "line 1\nline 2\nline 3\n",
      "line 1\nline 2 modified\nline 3\nline 4\n",
    );
    expect(diff.changeType).toBe("modified");
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0].header).toBe("@@ -1,3 +1,4 @@");
    expect(diff.hunks[0].lines.map((line) => line.kind)).toEqual([
      "context",
      "delete",
      "add",
      "context",
      "add",
    ]);
    expect(diff.hunks[0].lines[1].content).toBe("line 2\n");
    expect(diff.hunks[0].lines[1].oldLine).toBe(2);
    expect(diff.hunks[0].lines[1].newLine).toBeNull();
  });

  it("reports adds and deletes for empty sides", () => {
    expect(computeStructuredDiff("a", "", "hello\n").changeType).toBe("added");
    expect(computeStructuredDiff("a", "hello\n", "").changeType).toBe("deleted");
  });

  it("isolates task baselines from pre-existing user edits", async () => {
    const repo = tempDir("orbit-git-");
    git(repo, "init");
    git(repo, "config", "user.email", "test@orbit.local");
    git(repo, "config", "user.name", "Orbit Test");
    fs.writeFileSync(path.join(repo, "README.md"), "# Orbit\nline 2\nline 3\n");
    fs.writeFileSync(path.join(repo, "main.rs"), 'fn main() {\n    println!("v1");\n}\n');
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial");

    fs.writeFileSync(
      path.join(repo, "README.md"),
      "# Orbit\nuser pre-existing line\nline 3\n",
    );
    const baseline = await snapshotTaskBaseline(repo, ["README.md", "main.rs"]);
    const userPreEdit = baseline.fileContents.get("README.md")!;
    fs.writeFileSync(
      path.join(repo, "README.md"),
      "# Orbit\nuser pre-existing line\nline 3\nagent added line\n",
    );
    fs.writeFileSync(path.join(repo, "main.rs"), 'fn main() {\n    println!("v2");\n}\n');
    expect(await listGitStatus(repo)).toHaveLength(2);
    const taskDiff = computeStructuredDiff(
      "README.md",
      userPreEdit,
      fs.readFileSync(path.join(repo, "README.md"), "utf8"),
    );
    expect(taskDiff.additions).toBe(1);
    expect(taskDiff.deletions).toBe(0);
    const head = await gitShowHeadFile(repo, "main.rs");
    const mainDiff = computeStructuredDiff(
      "main.rs",
      head,
      fs.readFileSync(path.join(repo, "main.rs"), "utf8"),
    );
    expect(mainDiff.additions).toBe(1);
    expect(mainDiff.deletions).toBe(1);
    expect(await workspaceGitBranch(repo)).toBe("master");
  });
});

describe("workspace composer", () => {
  it("ranks file and directory matches while skipping ignored directories", async () => {
    const root = tempDir("orbit-search-");
    fs.mkdirSync(path.join(root, "src/features/chat"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(path.join(root, "assets"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/features/chat/ChatPane.tsx"), "export {}");
    fs.writeFileSync(path.join(root, "src/App.tsx"), "export {}");
    fs.writeFileSync(path.join(root, "assets/logo.png"), "png");
    fs.writeFileSync(path.join(root, "node_modules/pkg/ChatPane.tsx"), "ignored");

    const results = await searchWorkspaceFilesInRoot(root, "ChatPane", 10);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      relPath: "src/features/chat/ChatPane.tsx",
      kind: "file",
    });
    const images = await searchWorkspaceFilesInRoot(root, "logo.png", 10);
    expect(images[0].kind).toBe("image");
    const directories = await searchWorkspaceFilesInRoot(root, "chat", 10);
    expect(directories.some(
      (entry) => entry.relPath === "src/features/chat/" && entry.kind === "directory",
    )).toBe(true);
    const fuzzy = await searchWorkspaceFilesInRoot(root, "cpane", 10);
    expect(fuzzy[0].relPath).toBe("src/features/chat/ChatPane.tsx");
  });

  it("discovers project and user prompts and skills with project precedence", async () => {
    const base = tempDir("orbit-cmds-");
    const workspace = path.join(base, "ws");
    const home = path.join(base, "home");
    fs.mkdirSync(path.join(workspace, ".codex/prompts"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex/prompts"), { recursive: true });
    fs.mkdirSync(path.join(workspace, ".codex/skills/deploy"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex/skills/deploy"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex/skills/review-helper"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".codex/prompts/git-commit.md"),
      "---\ndescription: Project commit prompt\nargument-hint: scope\n---\nCommit $ARGUMENTS",
    );
    fs.writeFileSync(
      path.join(home, ".codex/prompts/git-commit.md"),
      "---\ndescription: User commit prompt\n---\nUser commit",
    );
    fs.writeFileSync(
      path.join(workspace, ".codex/skills/deploy/SKILL.md"),
      "---\nname: deploy\ndescription: Project deploy skill\n---\n# Deploy",
    );
    fs.writeFileSync(
      path.join(home, ".codex/skills/deploy/SKILL.md"),
      "---\nname: deploy\ndescription: User deploy skill\n---\n# Deploy",
    );
    fs.writeFileSync(
      path.join(home, ".codex/skills/review-helper/SKILL.md"),
      "---\nname: review-helper\ndescription: Help review PRs\n---\n# Review",
    );
    const commands = await discoverCustomSlashCommands(workspace, home);
    expect(commands).toHaveLength(3);
    const commit = commands.find((command) => command.name === "git-commit")!;
    expect(commit.source).toBe("project_prompt");
    expect(commit.argumentHint).toBe("scope");
    expect(commit.body).toBe("Commit $ARGUMENTS");
    const deploy = commands.find((command) => command.name === "deploy")!;
    expect(deploy.source).toBe("project_skill");
    expect(deploy.kind).toBe("skill");
    expect(commands.find((command) => command.name === "review-helper")!.source).toBe(
      "user_skill",
    );
  });
});

describe("file paths", () => {
  it("resolves relative, absolute and home paths and rejects invalid input", () => {
    const root = tempDir("orbit-links-");
    const docs = path.join(root, "docs");
    fs.mkdirSync(docs);
    const report = path.join(docs, "我的 Report.md");
    fs.writeFileSync(report, "report");
    const canonical = fs.realpathSync.native(report);
    expect(resolveMessageFile("docs/我的 Report.md", root, root)).toBe(canonical);
    expect(resolveMessageFile("~/docs/我的 Report.md", null, root)).toBe(canonical);
    expect(resolveMessageFile(report, null, root)).toBe(canonical);
    expect(resolveMessageFile("./docs/", root, root)).toBe(
      fs.realpathSync.native(docs),
    );
    expect(() => resolveMessageFile("docs/missing.md", root, root)).toThrow();
    expect(() => resolveMessageFile("docs/我的 Report.md", null, root)).toThrow(
      "请先选择文件所属项目",
    );
    expect(() => resolveMessageFile("", root, root)).toThrow("文件路径无效");
  });

  it("reads text safely and refuses to overwrite the source", () => {
    const root = tempDir("orbit-file-actions-");
    const source = path.join(root, "报告.md");
    fs.writeFileSync(source, "报告内容\n第二行");
    expect(readFileText(source)).toBe("报告内容\n第二行");
    const destination = path.join(root, "副本.md");
    copyFileTo(source, destination);
    expect(fs.readFileSync(destination)).toEqual(fs.readFileSync(source));
    expect(() => copyFileTo(source, source)).toThrow("不同的保存位置");
    const hardLink = path.join(root, "hard-link.md");
    fs.linkSync(source, hardLink);
    expect(() => copyFileTo(source, hardLink)).toThrow("不同的保存位置");
    fs.writeFileSync(destination, Buffer.from([0, 1, 2]));
    expect(() => readFileText(destination)).toThrow("仅支持复制文本文件内容");
    fs.writeFileSync(destination, Buffer.from([0xff, 0xfe, 0xfd]));
    expect(() => readFileText(destination)).toThrow("UTF-8");
    fs.writeFileSync(destination, Buffer.alloc(10 * 1024 * 1024 + 1));
    expect(() => readFileText(destination)).toThrow("10 MB");
    expect(() => readFileText(root)).toThrow("文件夹无法复制内容");
  });
});
