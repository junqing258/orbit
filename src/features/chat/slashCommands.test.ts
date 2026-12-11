import { describe, expect, it } from "vitest";
import {
  buildSlashArgOptions,
  buildSlashMenuItems,
  expandCustomPromptTemplate,
  filterSlashMenuItems,
  parseSlashInvocation,
} from "./slashCommands";

describe("slashCommands", () => {
  it("parses slash command name and trailing arguments", () => {
    expect(parseSlashInvocation("/diff")).toEqual({ name: "diff", args: "" });
    expect(parseSlashInvocation("  /rename  新会话标题  ")).toEqual({
      name: "rename",
      args: "新会话标题",
    });
    expect(parseSlashInvocation("/git-commit fix: routing\nwith details")).toEqual({
      name: "git-commit",
      args: "fix: routing\nwith details",
    });
    expect(parseSlashInvocation("hello /diff")).toBeNull();
  });

  it("builds and ranks built-in commands, custom prompts, and skills", () => {
    const items = buildSlashMenuItems([
      {
        name: "git-commit",
        description: "Generate commit message",
        argumentHint: "optional context",
        kind: "prompt",
        source: "user_prompt",
        path: "/home/.codex/prompts/git-commit.md",
        body: "Commit $ARGUMENTS",
      },
      {
        name: "deploy-helper",
        description: "Deploy workflow skill",
        argumentHint: null,
        kind: "skill",
        source: "project_skill",
        path: "/repo/.codex/skills/deploy-helper/SKILL.md",
        body: null,
      },
    ]);

    const exact = filterSlashMenuItems(items, "git-commit");
    expect(exact[0]).toMatchObject({ kind: "prompt", name: "git-commit" });

    const skill = filterSlashMenuItems(items, "deploy");
    expect(skill[0]).toMatchObject({ kind: "skill", name: "deploy-helper" });

    const byAlias = filterSlashMenuItems(items, "status");
    expect(byAlias.some((i) => i.name === "runtime")).toBe(true);
  });

  it("expands $ARGUMENTS and positional placeholders or appends free args", () => {
    expect(
      expandCustomPromptTemplate("Context: $ARGUMENTS\nDone.", "fix bug"),
    ).toBe("Context: fix bug\nDone.");

    expect(
      expandCustomPromptTemplate("Move $1 to $2", "src/a.ts src/b.ts"),
    ).toBe("Move src/a.ts to src/b.ts");

    expect(
      expandCustomPromptTemplate("Review this repository.", "focus on auth"),
    ).toBe("Review this repository.\n\nfocus on auth");
  });

  it("filters slash argument options for models, effort, and approval", () => {
    const opts = buildSlashArgOptions("model", "5.4", {
      availableModels: [
        { id: "gpt-5.3-codex", displayName: null, reasoningLevels: [] },
        { id: "gpt-5.4", displayName: "GPT 5.4", reasoningLevels: [] },
      ],
      currentModel: "gpt-5.3-codex",
      effortOptions: [
        { value: "low", short: "低", label: "低 · Low" },
        { value: "high", short: "高", label: "高 · High" },
      ],
      currentEffort: "low",
      currentApprovalPolicy: "on-request",
      currentSandboxMode: "workspace-write",
      currentTheme: "dark",
    });
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({ value: "gpt-5.4", active: false });
  });
});
