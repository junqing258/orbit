import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("后端已无任务时点击停止会退出思考状态并保留排队消息", async ({ page }) => {
  await installOrbitTauriE2E(page, {
    initialSessionStatus: "running",
    seedMessageCount: 2,
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "停止", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /思考中/ })).toBeVisible();
  await page.getByPlaceholder("和 Codex 一起工作").fill("稍后再执行");
  await page.getByRole("button", { name: "加入队列" }).click();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "停止", exact: true }),
  ).toBeHidden();
  await expect(page.getByRole("button", { name: /思考中/ })).toBeHidden();
  await expect(
    page.getByRole("button", { name: "发送", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "已停止", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "待发送消息队列" }),
  ).toContainText("稍后再执行");
  await expect(page.getByRole("button", { name: "继续队列" })).toBeVisible();
  await expect(
    page.getByText("当前会话没有正在运行的任务", { exact: true }),
  ).toBeHidden();
});

test("立即发送停止当前任务并优先发送选中消息，保留其他消息顺序", async ({
  page,
}) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("[APPROVAL] 当前任务");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText(/权限审批请求/)).toBeVisible();
  for (const prompt of ["排队消息一", "优先发送消息二"]) {
    await input.fill(prompt);
    await page.getByRole("button", { name: "加入队列" }).click();
  }
  await page.getByRole("button", { name: "立即发送排队消息 2" }).click();
  await expect(page.getByText(/权限审批请求/)).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const api = (
          window as unknown as {
            __ORBIT_E2E__: {
              getCommandLog: () => Array<{
                cmd: string;
                args: { input?: { prompt: string } };
              }>;
            };
          }
        ).__ORBIT_E2E__;
        return api
          .getCommandLog()
          .filter((command) => command.cmd === "agent_send_turn")
          .map((command) => command.args.input?.prompt);
      }),
    )
    .toEqual(["[APPROVAL] 当前任务", "优先发送消息二", "排队消息一"]);
  await expect(
    page.getByRole("region", { name: "待发送消息队列" }),
  ).toBeHidden();
});

test("活动记录、消息排队和输入框等宽", async ({ page }) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("[APPROVAL] 检查构建");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText(/权限审批请求/)).toBeVisible();
  await input.fill("完成后补充测试");
  await page.getByRole("button", { name: "加入队列" }).click();
  const queue = page.getByRole("region", { name: "待发送消息队列" });
  await expect(queue).toContainText("完成后补充测试");
  await page.getByRole("button", { name: "编辑排队消息 1" }).click();
  await page
    .getByRole("textbox", { name: "编辑排队消息", exact: true })
    .fill("补充回归测试");
  await page.getByRole("button", { name: "保存排队消息" }).click();
  await expect(queue).toContainText("补充回归测试");
  await page.getByRole("button", { name: "允许一次" }).click();
  await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();
  await expect(queue).toBeHidden();
  const prompts = await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: {
          getCommandLog: () => Array<{
            cmd: string;
            args: { input?: { prompt: string } };
          }>;
        };
      }
    ).__ORBIT_E2E__;
    return api
      .getCommandLog()
      .filter((command) => command.cmd === "agent_send_turn")
      .map((command) => command.args.input?.prompt);
  });
  expect(prompts).toEqual(["[APPROVAL] 检查构建", "补充回归测试"]);

  // Inject the same native item payloads emitted by the desktop event bridge.
  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    const base = {
      sessionId: "sess-initial",
      taskId: "activity-task",
      nativeItemId: null,
      seq: 10,
      role: "assistant",
    };
    const now = Date.now();
    const records = [
      {
        id: "qa-empty-reasoning",
        msgType: "reasoning",
        createdAt: now - 1,
        content: { summary: [], content: [], orbitStatus: "completed" },
      },
      {
        id: "qa-reasoning",
        msgType: "reasoning",
        createdAt: now,
        content: {
          summary: [{ text: "先检查构建配置，再核对测试结果。" }],
          orbitStatus: "completed",
          orbitStartedAt: now,
          orbitCompletedAt: now + 1000,
        },
      },
      {
        id: "qa-tool",
        msgType: "commandExecution",
        createdAt: now + 1000,
        content: {
          command: "pnpm test",
          status: "completed",
          aggregatedOutput: "18 tests passed",
          orbitStatus: "completed",
          orbitStartedAt: now + 1000,
          orbitCompletedAt: now + 57000,
        },
      },
      {
        id: "qa-answer",
        msgType: "agentMessage",
        createdAt: now + 57000,
        content: {
          text: "检查结束，测试全部通过。",
          phase: "final_answer",
          orbitStatus: "completed",
          orbitCompletedAt: now + 57000,
        },
      },
    ];
    for (const record of records)
      api.emitEvent("agent:item_upsert", { ...base, ...record });
  });
  await expect(page.getByText("检查结束，测试全部通过。")).toBeVisible();
  await expect(page.getByText("先检查构建配置，再核对测试结果。")).toBeHidden();
  const process = page.getByRole("button", { name: /用时/ }).last();
  await process.click();
  await expect(page.getByText("先检查构建配置，再核对测试结果。")).toBeHidden();
  await page.getByRole("button", { name: /思考摘要/ }).click();
  await expect(
    page.getByText("先检查构建配置，再核对测试结果。"),
  ).toBeVisible();
  await expect(page.getByText("正在思考…", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "调用了 1 个工具" }).click();
  await page.getByRole("button", { name: "pnpm test", exact: true }).click();
  await expect(page.getByText(/18 tests passed/)).toBeVisible();
  await expect(page.getByText("检查结束，测试全部通过。")).toBeVisible();
  for (const width of [1360, 760]) {
    await page.setViewportSize({ width, height: 960 });
    const geometry = await page.evaluate(() => {
      const timeline = document
        .querySelector("main .chat-content.relative")!
        .getBoundingClientRect();
      const composer = document
        .querySelector('textarea[placeholder="和 Codex 一起工作"]')!
        .closest(".chat-content")!
        .getBoundingClientRect();
      const scroller = document.querySelector("main .overflow-y-auto")!;
      return {
        left: timeline.left - composer.left,
        width: timeline.width - composer.width,
        overflow: scroller.scrollWidth > scroller.clientWidth,
      };
    });
    expect(Math.abs(geometry.left)).toBeLessThan(1);
    expect(Math.abs(geometry.width)).toBeLessThan(1);
    expect(geometry.overflow).toBe(false);
  }
});

test("发送首条及后续消息时用户提问立即显示在思考状态上方，无延迟闪烁", async ({
  page,
}) => {
  await installOrbitTauriE2E(page, { sendTurnDelayMs: 400 });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("第一条用户提问");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  // Immediately after click (before 400ms RPC resolves), user bubble must already be visible above thinking turn
  const userBubbles = page.getByLabel("用户消息");
  const assistantTurns = page.getByLabel("助手消息");
  await expect(userBubbles).toHaveCount(1);
  await expect(userBubbles.first()).toContainText("第一条用户提问");
  await expect(assistantTurns).toHaveCount(1);
  await expect(assistantTurns.first()).toContainText("思考中");

  const firstOrder = await page.evaluate(() => {
    const userBox = document
      .querySelector('[aria-label="用户消息"]')!
      .getBoundingClientRect();
    const assistantBox = document
      .querySelector('[aria-label="助手消息"]')!
      .getBoundingClientRect();
    return { userTop: userBox.top, assistantTop: assistantBox.top };
  });
  expect(firstOrder.userTop).toBeLessThan(firstOrder.assistantTop);

  // Expand thinking drawer before RPC resolves; it must remain expanded after resolution (no remount flash)
  const thinkingBtn = page.getByRole("button", { name: /思考中/ }).first();
  await thinkingBtn.click();
  await expect(thinkingBtn).toHaveAttribute("aria-expanded", "true");

  // Wait for first turn to complete and confirm no duplicate user bubble
  await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();
  await expect(userBubbles).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: /用时/ }).first(),
  ).toHaveAttribute("aria-expanded", "true");

  // Send a follow-up message under RPC delay: previous reply must stay completed and new user bubble appears above new thinking
  await input.fill("第二条追问");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  await expect(userBubbles).toHaveCount(2);
  await expect(userBubbles.nth(1)).toContainText("第二条追问");
  await expect(assistantTurns).toHaveCount(2);
  await expect(assistantTurns.first()).not.toContainText("思考中");
  await expect(assistantTurns.nth(1)).toContainText("思考中");

  const secondOrder = await page.evaluate(() => {
    const users = document.querySelectorAll('[aria-label="用户消息"]');
    const assistants = document.querySelectorAll('[aria-label="助手消息"]');
    return {
      secondUserTop: users[1].getBoundingClientRect().top,
      secondAssistantTop: assistants[1].getBoundingClientRect().top,
    };
  });
  expect(secondOrder.secondUserTop).toBeLessThan(
    secondOrder.secondAssistantTop,
  );

  // Wait for second turn to complete and confirm count remains 2
  await expect(page.getByRole("heading", { name: "诊断结果" })).toHaveCount(2);
  await expect(userBubbles).toHaveCount(2);
});

test("权限审批弹窗固定在输入框上方且多条以列表展示，不随会话列表滚动", async ({
  page,
}) => {
  await installOrbitTauriE2E(page, { seedMessageCount: 60 });
  await page.goto("/");
  await expect(page.locator("[data-index]").first()).toBeVisible();

  // Scroll conversation to the very top so any inline item at the bottom of the timeline would be off-screen
  await page.evaluate(() => {
    const scroller = document.querySelector("main .overflow-y-auto");
    if (scroller) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    }
  });

  // Emit two concurrent approval requests for the active session
  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    api.emitEvent("agent:approval_requested", {
      approvalId: "ap-e2e-1",
      runtimeId: "rt-e2e-1",
      sessionId: "sess-initial",
      taskId: "task-e2e-1",
      kind: "item/fileChange/requestApproval",
      summary: "modify src/features/chat/ChatPane.tsx",
      detail: {},
    });
    api.emitEvent("agent:approval_requested", {
      approvalId: "ap-e2e-2",
      runtimeId: "rt-e2e-1",
      sessionId: "sess-initial",
      taskId: "task-e2e-1",
      kind: "item/commandExecution/requestApproval",
      summary: "pnpm test",
      detail: {},
    });
  });

  const approvalRegion = page.getByRole("region", { name: "权限审批请求" });
  await expect(approvalRegion).toBeVisible();
  await expect(approvalRegion).toContainText("权限审批请求 · 2");
  await expect(approvalRegion.locator("ol > li")).toHaveCount(2);

  // Verify the approval panel is outside the scrollable timeline, directly above the composer, and aligned in width
  const layout = await page.evaluate(() => {
    const scroller = document.querySelector("main .overflow-y-auto")!;
    const approval = document.querySelector(
      'section[aria-label="权限审批请求"]',
    )!;
    const composerCard = document
      .querySelector('textarea[placeholder="和 Codex 一起工作"]')!
      .closest(".rounded-\\[22px\\]")!;
    const approvalBox = approval.getBoundingClientRect();
    const composerBox = composerCard.getBoundingClientRect();
    return {
      insideScroller: scroller.contains(approval),
      approvalBottom: approvalBox.bottom,
      composerTop: composerBox.top,
      leftDiff: Math.abs(approvalBox.left - composerBox.left),
      widthDiff: Math.abs(approvalBox.width - composerBox.width),
      inViewport:
        approvalBox.top >= 0 && approvalBox.bottom <= window.innerHeight,
    };
  });

  expect(layout.insideScroller).toBe(false);
  expect(layout.inViewport).toBe(true);
  expect(layout.approvalBottom).toBeLessThanOrEqual(layout.composerTop);
  expect(layout.leftDiff).toBeLessThan(1);
  expect(layout.widthDiff).toBeLessThan(1);

  // Resolve items one by one
  await approvalRegion.getByRole("button", { name: "允许一次" }).first().click();
  await expect(approvalRegion.locator("ol > li")).toHaveCount(1);
  await expect(approvalRegion).toContainText("pnpm test");

  await approvalRegion.getByRole("button", { name: "拒绝" }).click();
  await expect(approvalRegion).toBeHidden();
});

test("输入框支持文件附件、审批权限设置、供应商模型双栏选择与上下文容量进度环", async ({
  page,
}) => {
  await installOrbitTauriE2E(page, {
    nextPickedFiles: ["/Users/dev/orbit/README.md", "/Users/dev/orbit/ui.png"],
  });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  // 1. Add file attachments via "+" button
  await page.getByRole("button", { name: "添加文件附件" }).click();
  const attachmentBar = page.getByLabel("已选文件附件");
  await expect(attachmentBar).toContainText("README.md");
  await expect(attachmentBar).toContainText("ui.png");
  await page.getByRole("button", { name: "移除附件 ui.png" }).click();
  await expect(attachmentBar).not.toContainText("ui.png");

  // 2. Configure approval policy via shield icon
  await page.getByRole("button", { name: /审批权限设置/ }).click();
  await page.getByRole("radio", { name: /严格审批/ }).click();
  await expect(
    page.getByRole("button", { name: "审批权限设置：严格审批" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // 3. Switch provider, model, and effort via unified two-column picker
  await page.getByTitle(/切换供应商、模型与推理强度/).click();
  await page.getByRole("tab", { name: "Backup Relay" }).click();
  await page.getByRole("button", { name: "gpt-5.4" }).click();
  await page.getByRole("radio", { name: /推理强度：高/ }).click();
  await expect(page.getByTitle(/切换供应商、模型与推理强度/)).toContainText(
    "gpt-5.4",
  );
  await expect(page.getByTitle(/切换供应商、模型与推理强度/)).toContainText("高");
  await page.keyboard.press("Escape");

  // 4. Context capacity progress ring updates from live token usage event
  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    api.emitEvent("agent:token_usage_updated", {
      sessionId: "sess-initial",
      taskId: "t-usage",
      usedTokens: 60000,
      contextWindow: 200000,
      inputTokens: 52000,
      cachedInputTokens: 18000,
      outputTokens: 8000,
      reasoningOutputTokens: 1500,
      totalTokens: 60000,
    });
  });

  const ringBtn = page.getByRole("button", { name: "上下文容量：30%" });
  await expect(ringBtn).toBeVisible();
  await ringBtn.click();
  await expect(page.getByText("60.0K / 200K tokens")).toBeVisible();
  await page.keyboard.press("Escape");

  // Send message with attachment and verify backend received attachments + approvalPolicy
  await page.getByPlaceholder("和 Codex 一起工作").fill("请阅读附件");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();
  await expect(page.getByLabel("用户消息").first()).toContainText("README.md");

  const sentInput = await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: {
          getCommandLog: () => Array<{
            cmd: string;
            args: { input?: Record<string, unknown> };
          }>;
        };
      }
    ).__ORBIT_E2E__;
    return api
      .getCommandLog()
      .find((entry) => entry.cmd === "agent_send_turn")?.args.input;
  });

  expect(sentInput).toMatchObject({
    prompt: "请阅读附件",
    model: "gpt-5.4",
    reasoningEffort: "high",
    approvalPolicy: "untrusted",
    attachments: [
      { path: "/Users/dev/orbit/README.md", name: "README.md", kind: "file" },
    ],
  });
});

test("顶部移除 debug 图标且会话右边线在各桌面宽度下与顶部分割线对齐", async ({
  page,
}) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "请求路由调试" })).toHaveCount(0);

  await page.evaluate(() => {
    const api = (
      window as unknown as {
        __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void };
      }
    ).__ORBIT_E2E__;
    const now = Date.now();
    api.emitEvent("agent:item_upsert", {
      id: "align-user",
      sessionId: "sess-initial",
      taskId: "t-align",
      role: "user",
      msgType: "userMessage",
      createdAt: now - 2000,
      content: { text: "请输出对齐校验表格" },
    });
    api.emitEvent("agent:item_upsert", {
      id: "align-answer",
      sessionId: "sess-initial",
      taskId: "t-align",
      role: "assistant",
      msgType: "agentMessage",
      createdAt: now,
      content: {
        text: "| 列A | 列B | 列C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |",
        phase: "final_answer",
        orbitStatus: "completed",
        orbitCompletedAt: now,
      },
    });
  });

  await expect(page.locator("main table")).toBeVisible();

  for (const width of [1360, 1440, 1100, 960]) {
    await page.setViewportSize({ width, height: 960 });
    await page.waitForTimeout(60);
    const geometry = await page.evaluate(() => {
      const divider = document
        .querySelector("main [data-chat-header-divider]")!
        .getBoundingClientRect();
      const timeline = document
        .querySelector("main .chat-content.relative")!
        .getBoundingClientRect();
      const tableBox = document
        .querySelector("main table")!
        .parentElement!.getBoundingClientRect();
      const composer = document
        .querySelector('textarea[placeholder="和 Codex 一起工作"]')!
        .closest(".chat-content")!
        .getBoundingClientRect();
      const scroller = document.querySelector("main .overflow-y-auto")!;
      return {
        timelineRightDiff: timeline.right - divider.right,
        tableRightDiff: tableBox.right - divider.right,
        composerRightDiff: composer.right - divider.right,
        leftDiff: timeline.left - composer.left,
        overflow: scroller.scrollWidth > scroller.clientWidth,
      };
    });
    expect(Math.abs(geometry.timelineRightDiff)).toBeLessThan(1);
    expect(Math.abs(geometry.tableRightDiff)).toBeLessThan(1);
    expect(Math.abs(geometry.composerRightDiff)).toBeLessThan(1);
    expect(Math.abs(geometry.leftDiff)).toBeLessThan(1);
    expect(geometry.overflow).toBe(false);
  }
});
