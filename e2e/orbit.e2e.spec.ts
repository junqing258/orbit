import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test.describe("Orbit Desktop E2E", () => {
  test("工作空间添加、多会话切换与流式 Markdown/代码块渲染", async ({ page }) => {
    await installOrbitTauriE2E(page, {
      nextPickedDirectory: "/Users/dev/agent-demo",
    });
    await page.goto("/");

    // Initial workspace & session loaded
    await expect(page.getByText("初始研发会话").first()).toBeVisible();
    await expect(page.getByText("orbit · /Users/dev/orbit")).toBeVisible();

    // Send a prompt and verify streamed Markdown heading + highlighted code block
    const input = page.getByPlaceholder(/输入任务指令/);
    await input.fill("帮我检查 Orbit 架构");
    await page.getByRole("button", { name: "发送" }).click();

    await expect(page.getByText("帮我检查 Orbit 架构")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "诊断结果" }),
    ).toBeVisible();
    await expect(page.locator("pre code")).toContainText("orbit_ready");

    // Create a second session and verify message isolation
    await page.getByRole("button", { name: "新建会话" }).click();
    await expect(page.getByText("新会话 #2").first()).toBeVisible();
    await expect(
      page.getByText("轻量级 Coding Agent 桌面工作台"),
    ).toBeVisible();

    // Switch back to initial session and confirm messages persisted
    await page.getByRole("button", { name: "初始研发会话" }).click();
    await expect(
      page.getByRole("heading", { name: "诊断结果" }),
    ).toBeVisible();

    // Add a new local project directory via native dialog
    await page.getByRole("button", { name: "添加本地项目" }).click();
    await expect(
      page.getByRole("button", { name: "agent-demo", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("agent-demo · /Users/dev/agent-demo")).toBeVisible();
  });

  test("中文输入法（IME）防误发与权限审批卡片闭环", async ({ page }) => {
    await installOrbitTauriE2E(page);
    await page.goto("/");

    const input = page.getByPlaceholder(/输入任务指令/);
    await input.fill("[APPROVAL] 执行单测");

    // Simulate active IME composition: Enter must NOT trigger agent_send_turn
    await input.dispatchEvent("compositionstart");
    await input.press("Enter");
    const sentDuringIme = await page.evaluate(() => {
      const api = (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{ cmd: string }> } }).__ORBIT_E2E__;
      return api.getCommandLog().filter((c) => c.cmd === "agent_send_turn").length;
    });
    expect(sentDuringIme).toBe(0);

    // Finish composition, then Enter triggers send
    await input.dispatchEvent("compositionend");
    await input.press("Enter");

    // Inline approval card should appear and complete turn upon acceptance
    await expect(page.getByText(/权限审批请求/)).toBeVisible();
    await expect(page.getByText("pnpm test:rust")).toBeVisible();

    await page.getByRole("button", { name: "允许一次" }).click();

    await expect(page.getByText(/权限审批请求/)).toBeHidden();
    await expect(page.getByText("审批已处理：accept")).toBeVisible();
  });

  test("零重启供应商切换、CC Switch 热刷新与设置弹窗", async ({ page }) => {
    await installOrbitTauriE2E(page);
    await page.goto("/");

    // Default provider shown in sidebar status card
    const sidebar = page.locator("aside").first();
    await expect(sidebar.getByText("OpenRouter")).toBeVisible();

    // Switch default provider directly from composer dropdown without restart
    const providerSelect = page.getByTitle(/选择供应商/);
    await providerSelect.selectOption("ccswitch:relay");
    await expect(sidebar.getByText("Backup Relay")).toBeVisible();

    // Open Settings & Provider dialog
    await page.getByRole("button", { name: "设置与供应商管理" }).click();
    await expect(
      page.getByRole("heading", { name: "Orbit 本地偏好与供应商设置" }),
    ).toBeVisible();

    // CC Switch detection status inside Providers tab
    await expect(page.getByText("已检测 · 2 个")).toBeVisible();
    await expect(page.getByText(/sqlite · 严格只读/)).toBeVisible();

    // Test connection on first provider
    await page.getByRole("button", { name: "测试连接" }).first().click();
    await expect(page.getByText("连接成功 (HTTP 200) (42ms)")).toBeVisible();

    // Trigger manual CC Switch refresh and observe version update
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(page.getByText(/vv2refreshed/)).toBeVisible();

    // Add a custom provider and verify it appears in the list
    await page.getByPlaceholder(/供应商名称/).fill("Self-Hosted Gateway");
    await page.getByPlaceholder(/Base URL/).fill("https://gw.internal.local/v1");
    await page.getByPlaceholder(/API Key/).fill("sk-e2e-secret");
    await page.getByRole("button", { name: "添加供应商" }).click();
    await expect(
      page.getByText("Self-Hosted Gateway", { exact: true }),
    ).toBeVisible();

    // Switch to Engine tab and verify Codex CLI detection
    await page.getByRole("tab", { name: /引擎与路径/ }).click();
    await expect(page.getByText(/codex-cli 0\.175\.0/)).toBeVisible();
  });

  test("右侧辅助面板：结构化代码 Diff 与 Runtime 状态", async ({ page }) => {
    await installOrbitTauriE2E(page);
    await page.goto("/");

    // Right panel hidden by default (PRD 8.1)
    await expect(page.getByText("工作区详情")).toBeHidden();

    // Expand right panel
    await page.getByRole("button", { name: "展开/收起工作区详情" }).click();
    await expect(page.getByText("工作区详情")).toBeVisible();
    await expect(page.getByRole("button", { name: /src\/App\.tsx/ })).toBeVisible();

    // Click changed file to inspect structured diff hunks
    await page.getByRole("button", { name: /src\/App\.tsx/ }).click();
    await expect(page.getByText("@@ -10,4 +10,5 @@")).toBeVisible();
    await expect(page.getByText("+2", { exact: true })).toBeVisible();
    await expect(page.getByText("-1", { exact: true })).toBeVisible();
    await expect(page.getByText(/orbit-v2/)).toBeVisible();

    // Switch to Runtime tab
    await page.getByRole("tab", { name: /Runtime/ }).click();
    await expect(page.getByText("PID: 42420")).toBeVisible();
    await expect(page.getByText("运行中任务: 0")).toBeVisible();
  });

  test("长会话虚拟列表：1,000 条消息仅渲染可视窗口 DOM 且支持滚动锚定", async ({
    page,
  }) => {
    await installOrbitTauriE2E(page, { seedMessageCount: 1000 });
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

    await expect(
      page.getByRole("button", { name: "回到底部" }),
    ).toBeVisible();
  });
});
