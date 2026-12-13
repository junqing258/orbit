import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./helpers/fixtures";

function git(repo: string, ...args: string[]) {
  execFileSync("git", args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Orbit E2E",
      GIT_AUTHOR_EMAIL: "e2e@orbit.local",
      GIT_COMMITTER_NAME: "Orbit E2E",
      GIT_COMMITTER_EMAIL: "e2e@orbit.local",
    },
  });
}

test.describe("Composer Slash Command & @ Mention E2E", () => {
  test("支持 Slash 命令搜索、参数补全、工作台快捷操作与自定义提示词展开", async ({
    page,
    daemon,
  }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    const repo = workspace.rootPath;
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    fs.mkdirSync(path.join(repo, ".codex", "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".codex", "prompts", "git-commit.md"),
      "---\ndescription: 生成提交信息\nargument-hint: scope\n---\n请生成提交信息，补充上下文：$ARGUMENTS",
    );
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    fs.writeFileSync(path.join(repo, "README.md"), "hello orbit\n");
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");

    const input = page.getByPlaceholder("和 Codex 一起工作");
    await expect(input).toBeVisible();

    // 1. Type `/` to open Slash command menu and execute `/diff`
    await input.fill("/di");
    const slashMenu = page.getByRole("listbox", { name: "Slash 命令菜单" });
    await expect(slashMenu).toBeVisible();
    await expect(slashMenu).toContainText("/diff");

    await input.press("Enter");
    await expect(page.getByText("工作区代码变更")).toBeVisible();
    await expect(input).toHaveValue("");

    // 2. Use `/effort` with interactive argument completion menu
    await input.fill("/eff");
    await input.press("Enter");
    await expect(input).toHaveValue("/effort ");
    const argMenu = page.getByRole("listbox", { name: "命令参数选项" });
    await expect(argMenu).toBeVisible();
    await argMenu.getByRole("option", { name: /high/ }).click();
    await expect(page.getByRole("status")).toContainText("推理强度已切换为：高");

    // 3. Run custom prompt `/git-commit` with arguments and verify expanded prompt is sent
    await input.fill("/git-commit 优化斜杠命令交互");
    await input.press("Enter");

    await expect(
      page.getByText("请生成提交信息，补充上下文：优化斜杠命令交互", { exact: true }),
    ).toBeVisible();
  });

  test("支持 @ 检索工作区文件与 Skill 并作为结构化附件随消息发送", async ({
    page,
    daemon,
  }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    const repo = workspace.rootPath;
    const chatPane = path.join(repo, "src", "features", "chat", "ChatPane.tsx");
    fs.mkdirSync(path.dirname(chatPane), { recursive: true });
    fs.writeFileSync(chatPane, "export const ChatPane = 1;\n");
    const skillFile = path.join(repo, ".codex", "skills", "code-review", "SKILL.md");
    fs.mkdirSync(path.dirname(skillFile), { recursive: true });
    fs.writeFileSync(
      skillFile,
      "---\nname: code-review\ndescription: Review code\n---\n# Review\n",
    );
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");

    const input = page.getByPlaceholder("和 Codex 一起工作");
    await input.click();
    await input.type("请分析 @ChatPane");

    const mentionMenu = page.getByRole("listbox", { name: "@ 引用菜单" });
    await expect(mentionMenu).toBeVisible();
    await expect(mentionMenu).toContainText("ChatPane.tsx");
    await input.press("Enter");

    await expect(input).toHaveValue("请分析 @src/features/chat/ChatPane.tsx ");
    const chipBar = page.getByLabel("已选文件附件");
    await expect(chipBar).toContainText("src/features/chat/ChatPane.tsx");

    // Trigger `@` via toolbar button and pick Skill
    await page.getByRole("button", { name: "引用文件或 Skill" }).click();
    await expect(mentionMenu).toBeVisible();
    await mentionMenu.getByRole("option", { name: /@code-review/ }).click();
    await expect(chipBar).toContainText("code-review");

    await page.getByRole("button", { name: "发送" }).click();

    await expect(
      page.getByText("请分析 @src/features/chat/ChatPane.tsx @code-review"),
    ).toBeVisible();

    const sendCall = (await daemon.commands()).find(
      (command) => command.cmd === "agent_send_turn",
    );
    const sentAttachments = (
      sendCall?.args as { input?: { attachments?: unknown[] } } | undefined
    )?.input?.attachments;
    expect(sentAttachments).toEqual([
      {
        path: chatPane,
        name: "src/features/chat/ChatPane.tsx",
        kind: "file",
      },
      {
        path: skillFile,
        name: "code-review",
        kind: "skill",
      },
    ]);
  });

  test("会话中切换模型时展示性能下降提醒，支持恢复原模型或一键新建会话", async ({
    page,
    daemon,
  }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");

    const input = page.getByPlaceholder("和 Codex 一起工作");
    await expect(input).toBeVisible();

    // Send a first turn so the session has active conversation history
    await input.fill("[REPLY]先检查当前代码结构");
    await input.press("Enter");
    await expect(page.getByText("先检查当前代码结构", { exact: true })).toBeVisible();

    // Opening model picker during an ongoing session shows preventive reminder
    const picker = page.getByTitle(/切换供应商、模型与推理强度/);
    await picker.click();
    await expect(page.getByRole("note")).toContainText(
      "会话中切换模型可能导致提示词缓存失效与性能下降",
    );

    // Switching to another model shows the alert banner above the composer
    await page.getByRole("button", { name: /account-model/ }).click();
    await page.keyboard.press("Escape");

    const warning = page.getByRole("alert", {
      name: "会话中切换模型性能提醒",
    });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("gpt-5.3-codex → account-model");
    await expect(warning).toContainText("性能下降");

    // Restoring previous model clears the warning
    await warning.getByRole("button", { name: "恢复原模型" }).click();
    await expect(warning).toBeHidden();
    await expect(picker).toContainText("gpt-5.3-codex");

    // Switching again via `/model` triggers the warning and allows creating a new session
    await input.fill("/model account-model");
    await input.press("Enter");
    await expect(warning).toBeVisible();

    await warning.getByRole("button", { name: "新建会话" }).click();
    await expect(warning).toBeHidden();
    await expect(page.getByRole("status")).toContainText(
      "已使用 account-model 创建新会话",
    );
  });
});
