import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./helpers/fixtures";

test.describe("Orbit Desktop E2E", () => {
  test("工作空间添加、多会话切换与流式 Markdown/代码块渲染", async ({ page, daemon }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    await daemon.seedSession(workspace.id, "初始研发会话");
    const picked = daemon.makeDirectory("agent-demo");
    await page.addInitScript(
      (directory: string) => {
        (window as unknown as Record<string, unknown>).__ORBIT_TEST_PICK__ = {
          directory,
        };
      },
      picked,
    );
    await page.goto("/");

    // Initial workspace & session loaded from the real daemon database.
    await expect(page.getByText("初始研发会话").first()).toBeVisible();
    await expect(page.locator("aside").getByRole("button", { name: "orbit", exact: true })).toBeVisible();

    // Send a prompt and verify the real mock LLM turn streams into Markdown + code.
    const input = page.getByPlaceholder(/输入任务指令|和 Orbit 一起工作/);
    await input.fill("[MARKDOWN] 帮我检查 Orbit 架构");
    await page.getByRole("button", { name: "发送" }).click();

    await expect(page.getByText(/帮我检查 Orbit 架构/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();
    await expect(page.locator("pre code")).toContainText("orbit_ready");
    // 等本轮真正结束（状态回到空闲）后再切换会话，确保助手消息已落库。
    await expect(page.getByText("执行中")).toBeHidden();

    // Create a second session and verify message isolation.
    await page.getByRole("button", { name: "新建会话" }).click();
    await expect(page.getByText("新会话").first()).toBeVisible();

    // Switch back to the initial session; messages come back from the database.
    await page.getByRole("button", { name: "初始研发会话" }).click();
    await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();

    // Add a new local project directory through the injected test picker.
    await page.getByRole("button", { name: "添加本地项目" }).click();
    await expect(
      page.locator("aside").getByRole("button", { name: "agent-demo", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "项目：agent-demo" })).toBeVisible();
  });

  test("中文输入法（IME）防误发与权限审批卡片闭环", async ({ page, daemon }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");

    const input = page.getByPlaceholder(/输入任务指令|和 Orbit 一起工作/);
    await input.fill("[APPROVAL] 执行单测");

    // Simulate active IME composition: Enter must NOT trigger agent_send_turn.
    await input.dispatchEvent("compositionstart");
    await input.press("Enter");
    await page.waitForTimeout(200);
    const sentDuringIme = (await daemon.commands()).filter(
      (command) => command.cmd === "agent_send_turn",
    );
    expect(sentDuringIme).toHaveLength(0);

    // Finish composition, then Enter triggers send.
    await input.dispatchEvent("compositionend");
    await input.press("Enter");

    // Inline approval card should appear and complete turn upon acceptance.
    await expect(page.getByText(/权限审批请求/)).toBeVisible();
    await expect(
      page.getByText("执行命令：touch /orbit-e2e-approval/ok", { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "允许一次" }).click();

    await expect(page.getByText("执行命令：touch /orbit-e2e-approval/ok")).toBeHidden();
    await expect(page.getByText("approval=accept", { exact: true })).toBeVisible();
  });

  test("零重启供应商切换与设置弹窗", async ({ page, daemon }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");
    await expect(page.getByText("初始研发会话").first()).toBeVisible();
    await page.waitForTimeout(200);

    const now = Date.now();
    await daemon.emit("provider:config_refreshed", {
      ccswitchDetected: true,
      providers: [
        {
          id: "mock",
          name: "Mock Provider",
          source: "custom",
          agentType: "codex",
          baseUrl: daemon.mockBaseUrl,
          credentialRef: null,
          hasCredential: false,
          defaultModel: "mock-model",
          models: [
            {
              id: "mock-model",
              displayName: "Mock Model",
              reasoningLevels: ["low", "medium", "high"],
            },
          ],
          configVersion: "mock-v1",
          enabled: true,
          updatedAt: now,
          apiFormat: "openai-responses",
        },
        {
          id: "ccswitch:openrouter",
          name: "OpenRouter",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://openrouter.ai/api/v1",
          credentialRef: "ccswitch:readonly:openrouter",
          hasCredential: true,
          defaultModel: "gpt-5.3-codex",
          icon: "openrouter",
          iconColor: "#6566F1",
          configVersion: "v1a2b3c",
          enabled: true,
          updatedAt: now,
        },
        {
          id: "ccswitch:relay",
          name: "Backup Relay",
          source: "ccswitch",
          agentType: "codex",
          baseUrl: "https://relay.example.com/v1",
          credentialRef: "ccswitch:readonly:relay",
          hasCredential: true,
          defaultModel: "gpt-5.3-codex",
          configVersion: "v9z8y7x",
          enabled: true,
          updatedAt: now,
        },
      ],
    });

    // Default provider shown in sidebar status card.
    const sidebar = page.locator("aside").first();
    await expect(sidebar.getByText("Mock Provider")).toBeVisible();

    // Switch default provider directly from composer dropdown without restart.
    await page.getByTitle(/切换供应商/).click();
    await expect(page.getByRole("tablist", { name: "选择模型供应商" })).toBeVisible();
    await page.getByRole("tab", { name: "Backup Relay" }).click();
    await expect(sidebar.getByText("Backup Relay")).toBeVisible();
    const defaults = (await daemon.commands()).filter(
      (command) => command.cmd === "provider_set_default",
    );
    expect(defaults.at(-1)?.args).toMatchObject({ providerId: "ccswitch:relay" });

    // Open Settings & Provider dialog.
    await page.getByRole("button", { name: "设置与供应商管理" }).click();
    await expect(
      page.getByRole("heading", { name: "设置" }),
    ).toBeVisible();
    await expect(page.getByText("未检测到 CC Switch")).toBeVisible();
    await expect(page.getByRole("button", { name: "打开 CC Switch" })).toBeVisible();

    // Kernel tab reports the built-in kernel capability.
    await page.getByRole("tab", { name: /内核设置/ }).click();
    await expect(page.getByText("独立 Agent 内核（Orbit）")).toBeVisible();
  });

  test("右侧辅助面板：结构化代码 Diff 与 Runtime 状态", async ({ page, daemon }) => {
    const repoDir = daemon.makeDirectory("orbit-repo");
    const appFile = path.join(repoDir, "src", "App.tsx");
    fs.mkdirSync(path.dirname(appFile), { recursive: true });
    fs.writeFileSync(
      appFile,
      "export const app = 1;\nexport const b = 2;\nexport const c = 3;\n",
    );
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Orbit E2E",
          GIT_AUTHOR_EMAIL: "e2e@orbit.local",
          GIT_COMMITTER_NAME: "Orbit E2E",
          GIT_COMMITTER_EMAIL: "e2e@orbit.local",
        },
      });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    fs.writeFileSync(
      appFile,
      "export const app = 1;\nexport const b = 2;\nexport const orbitV2 = 3;\nexport const d = 4;\n",
    );

    const workspace = await daemon.rpc<{ id: string }>("workspace_add", {
      rootPath: repoDir,
      name: "orbit",
    });
    await daemon.seedSession(workspace.id, "初始研发会话");
    await page.goto("/");

    // Run one turn so a runtime exists for the Runtime tab.
    await page.getByPlaceholder(/输入任务指令|和 Orbit 一起工作/).fill("[REPLY]ok");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByText("ok", { exact: true })).toBeVisible();

    // Right panel hidden by default (PRD 8.1)
    await expect(page.getByText("工作区详情")).toBeHidden();
    await page.getByRole("button", { name: "展开/收起工作区详情" }).click();
    await expect(page.getByText("工作区详情")).toBeVisible();
    await expect(page.getByRole("button", { name: /src\/App\.tsx/ })).toBeVisible();

    await page.getByRole("button", { name: /src\/App\.tsx/ }).click();
    await expect(page.getByText(/@@ -\d+,\d+ \+\d+,\d+ @@/)).toBeVisible();
    await expect(page.getByText(/orbitV2/)).toBeVisible();

    // Switch to Runtime tab
    await page.getByRole("tab", { name: /Runtime/ }).click();
    await expect(page.getByText("内置运行时")).toBeVisible();
    await expect(page.getByText("运行中任务: 0")).toBeVisible();
  });

  test("长会话虚拟列表：1,000 条消息仅渲染可视窗口 DOM 且支持滚动锚定", async ({
    page,
    daemon,
  }) => {
    const workspace = await daemon.seedWorkspace("orbit");
    const session = await daemon.seedSession(workspace.id, "初始研发会话");
    await daemon.seedMessages(session.id, 1000, "历史压测消息");
    await page.goto("/");

    // Wait for virtualized messages to render
    const renderedCards = page.locator("[data-index]");
    await expect(renderedCards.first()).toBeVisible();

    // Verify virtualization: rendered DOM nodes must be vastly fewer than 1,000
    const count = await renderedCards.count();
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(60);

    // Scroll to top and verify "回到底部" button appears (does not force-scroll back)
    await page.evaluate(() => {
      const container = document.querySelector("main div.overflow-y-auto");
      if (container) {
        container.scrollTop = 0;
        container.dispatchEvent(new Event("scroll"));
      }
    });

    await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
  });
});
