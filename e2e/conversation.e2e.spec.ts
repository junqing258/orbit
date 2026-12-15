import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./helpers/fixtures";

test("后端已无任务时点击停止会退出思考状态并保留排队消息", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await daemon.seedMessages(session.id, 2, "历史消息");
  await daemon.setSessionStatus(session.id, "running");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /思考中/ })).toBeVisible();
  await page.getByPlaceholder("和 Orbit 一起工作").fill("稍后再执行");
  await page.getByRole("button", { name: "加入队列" }).click();
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: /思考中/ })).toBeHidden();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "已停止", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "待发送消息队列" })).toContainText(
    "稍后再执行",
  );
  await expect(page.getByRole("button", { name: "继续队列" })).toBeVisible();
  await expect(
    page.getByText("当前会话没有正在运行的任务", { exact: true }),
  ).toBeHidden();
});

test("立即发送停止当前任务并优先发送选中消息，保留其他消息顺序", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  const input = page.getByPlaceholder("和 Orbit 一起工作");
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
    .poll(async () =>
      (await daemon.commands())
        .filter((command) => command.cmd === "agent_send_turn")
        .map(
          (command) =>
            (command.args as { input?: { prompt?: string } } | undefined)?.input
              ?.prompt,
        ),
    )
    .toEqual(["[APPROVAL] 当前任务", "优先发送消息二", "排队消息一"]);
  await expect(page.getByRole("region", { name: "待发送消息队列" })).toBeHidden();
});

test("活动记录、消息排队和输入框等宽", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  const activitySession = await daemon.seedSession(workspace.id, "活动记录会话");
  await page.goto("/");
  await page.locator("aside").getByRole("button", { name: "初始研发会话", exact: true }).click();
  await expect(page.locator("main header h1")).toHaveText("初始研发会话");
  const input = page.getByPlaceholder("和 Orbit 一起工作");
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
  await expect(page.getByText("approval=accept", { exact: true })).toBeVisible();
  await expect(queue).toBeHidden();
  const prompts = (await daemon.commands())
    .filter((command) => command.cmd === "agent_send_turn")
    .map(
      (command) =>
        (command.args as { input?: { prompt?: string } } | undefined)?.input
          ?.prompt,
    );
  expect(prompts).toEqual(["[APPROVAL] 检查构建", "补充回归测试"]);

  // Inject the same native item payloads emitted by the desktop event bridge
  // into a fresh session so the synthetic turn has no real final answer.
  await page.locator("aside").getByRole("button", { name: "活动记录会话", exact: true }).click();
  await expect(page.locator("main header h1")).toHaveText("活动记录会话");
  await expect(page.getByText("approval=accept", { exact: true })).toBeHidden();
  const now = Date.now();
  const base = {
    sessionId: activitySession.id,
    taskId: "activity-task",
    nativeItemId: null,
    role: "assistant",
  };
  const records = [
    {
      id: "qa-empty-reasoning",
      seq: 10,
      msgType: "reasoning",
      createdAt: now - 1,
      content: { summary: [], content: [], orbitStatus: "completed" },
    },
    {
      id: "qa-reasoning",
      seq: 11,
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
      seq: 12,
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
      seq: 13,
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
  for (const record of records) {
    await daemon.emit("agent:item_upsert", { ...base, ...record });
  }
  await expect(page.getByText("检查结束，测试全部通过。")).toBeVisible();
  await expect(page.getByText("先检查构建配置，再核对测试结果。")).toBeHidden();
  const process = page.getByRole("button", { name: /用时/ }).last();
  await process.click();
  await expect(page.getByText("先检查构建配置，再核对测试结果。")).toBeHidden();
  await page.getByRole("button", { name: /思考摘要/ }).click();
  await expect(page.getByText("先检查构建配置，再核对测试结果。")).toBeVisible();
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
        .querySelector('textarea[placeholder="和 Orbit 一起工作"]')!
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
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  const input = page.getByPlaceholder("和 Orbit 一起工作");
  await input.fill("[DELAY] 第一条用户提问");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  // Immediately after click, user bubble must already be visible above thinking turn.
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

  // Expand thinking drawer before completion; it must remain expanded after resolution.
  const thinkingBtn = page.getByRole("button", { name: /思考中/ }).first();
  await thinkingBtn.click();
  await expect(thinkingBtn).toHaveAttribute("aria-expanded", "true");

  // Wait for first turn to complete and confirm no duplicate user bubble.
  await expect(page.getByText("Hello from mock LLM!", { exact: true })).toBeVisible();
  await expect(userBubbles).toHaveCount(1);
  await expect(page.getByRole("button", { name: /用时/ }).first()).toHaveAttribute(
    "aria-expanded",
    "true",
  );

  // Send a follow-up message; previous reply stays completed and new user bubble appears above new thinking.
  await input.fill("[DELAY] 第二条追问");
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
  expect(secondOrder.secondUserTop).toBeLessThan(secondOrder.secondAssistantTop);

  // Wait for second turn to complete and confirm counts remain 2.
  await expect(page.getByText("Hello from mock LLM!", { exact: true })).toHaveCount(2);
  await expect(userBubbles).toHaveCount(2);
});

test("权限审批弹窗固定在输入框上方且多条以列表展示，不随会话列表滚动", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await daemon.seedMessages(session.id, 60, "历史消息");
  await page.goto("/");
  await expect(page.locator("[data-index]").first()).toBeVisible();
  await page.waitForTimeout(200);

  // Scroll conversation to the very top so any inline item at the bottom would be off-screen.
  await page.evaluate(() => {
    const scroller = document.querySelector("main .overflow-y-auto");
    if (scroller) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    }
  });

  // Emit two concurrent approval requests for the active session.
  for (const [approvalId, kind, summary] of [
    ["ap-e2e-1", "item/fileChange/requestApproval", "modify src/features/chat/ChatPane.tsx"],
    ["ap-e2e-2", "item/commandExecution/requestApproval", "pnpm test"],
  ] as const) {
    await daemon.emit("agent:approval_requested", {
      approvalId,
      runtimeId: "rt-e2e-1",
      sessionId: session.id,
      taskId: "task-e2e-1",
      kind,
      summary,
      detail: {},
    });
  }

  const approvalRegion = page.getByRole("region", { name: "权限审批请求" });
  await expect(approvalRegion).toBeVisible();
  await expect(approvalRegion).toContainText("权限审批请求 · 2");
  await expect(approvalRegion.locator("ol > li")).toHaveCount(2);

  // Verify the approval panel is outside the scrollable timeline, directly above the composer, and aligned in width.
  const layout = await page.evaluate(() => {
    const scroller = document.querySelector("main .overflow-y-auto")!;
    const approval = document.querySelector('section[aria-label="权限审批请求"]')!;
    const composerCard = document
      .querySelector('textarea[placeholder="和 Orbit 一起工作"]')!
      .closest(".rounded-\\[22px\\]")!;
    const approvalBox = approval.getBoundingClientRect();
    const composerBox = composerCard.getBoundingClientRect();
    return {
      insideScroller: scroller.contains(approval),
      approvalBottom: approvalBox.bottom,
      composerTop: composerBox.top,
      leftDiff: Math.abs(approvalBox.left - composerBox.left),
      widthDiff: Math.abs(approvalBox.width - composerBox.width),
      inViewport: approvalBox.top >= 0 && approvalBox.bottom <= window.innerHeight,
    };
  });

  expect(layout.insideScroller).toBe(false);
  expect(layout.inViewport).toBe(true);
  expect(layout.approvalBottom).toBeLessThanOrEqual(layout.composerTop);
  expect(layout.leftDiff).toBeLessThan(1);
  expect(layout.widthDiff).toBeLessThan(1);
});

test("输入框支持文件附件、审批权限设置、供应商模型双栏选择与上下文容量进度环", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  const readme = path.join(workspace.rootPath, "README.md");
  const image = path.join(workspace.rootPath, "ui.png");
  fs.writeFileSync(readme, "readme\n");
  fs.writeFileSync(image, "");
  await page.addInitScript(
    ({ files }: { files: string[] }) => {
      const w = window as unknown as Record<string, unknown>;
      w.__ORBIT_TEST_PICK__ = { files };
      // Browser E2E stands in for Electron's preload native bridge.
      w.orbitDesktopNative = {
        pickDirectory: async () => null,
        pickFiles: async () => files,
        openExternal: async () => {},
        fileAction: async () => null,
        getPathForFile: () => "",
      };
    },
    { files: [readme, image] },
  );
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.waitForTimeout(200);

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
        updatedAt: Date.now(),
        apiFormat: "openai-responses",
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
        updatedAt: Date.now(),
      },
    ],
  });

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
  await expect(page.getByRole("button", { name: "审批权限设置：严格审批" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 3. Switch provider, model, and effort via unified two-column picker
  await page.getByTitle(/切换供应商、模型与推理强度/).click();
  await page.getByRole("tab", { name: "Backup Relay" }).click();
  await page.getByRole("button", { name: "gpt-5.3-codex", exact: true }).click();
  await page.getByRole("radio", { name: /推理强度：高/ }).click();
  // 切回真实可用的 Mock Provider，并重新选择模型/推理强度。
  await page.getByRole("tab", { name: "Mock Provider" }).click();
  await page.getByText("mock-model", { exact: true }).click();
  await page.getByRole("radio", { name: /推理强度：高/ }).click();
  await expect(page.getByTitle(/切换供应商、模型与推理强度/)).toContainText("Mock Model");
  await expect(page.getByTitle(/切换供应商、模型与推理强度/)).toContainText("高");
  await page.keyboard.press("Escape");

  // 4. Context capacity progress ring updates from live token usage event
  await daemon.emit("agent:token_usage_updated", {
    sessionId: session.id,
    taskId: "t-usage",
    usedTokens: 60000,
    contextWindow: 200000,
    inputTokens: 52000,
    cachedInputTokens: 18000,
    outputTokens: 8000,
    reasoningOutputTokens: 1500,
    totalTokens: 60000,
  });

  const ringBtn = page.getByRole("button", { name: "上下文容量：30%" });
  await expect(ringBtn).toBeVisible();
  await ringBtn.click();
  await expect(page.getByText("60.0K / 200K tokens")).toBeVisible();
  await page.keyboard.press("Escape");

  // Send message with attachment and verify backend received attachments + approvalPolicy
  await page.getByPlaceholder("和 Orbit 一起工作").fill("请阅读附件");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("Hello from mock LLM!", { exact: true })).toBeVisible();
  await expect(page.getByLabel("用户消息").first()).toContainText("README.md");

  const sendCall = (await daemon.commands()).find(
    (command) => command.cmd === "agent_send_turn",
  );
  expect(sendCall?.args).toMatchObject({
    input: {
      prompt: "请阅读附件",
      model: "mock-model",
      reasoningEffort: "high",
      approvalPolicy: "untrusted",
      attachments: [{ path: readme, name: "README.md", kind: "file" }],
    },
  });
});

test("顶部移除 debug 图标且会话右边线在各桌面宽度下与顶部分割线对齐", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "请求路由调试" })).toHaveCount(0);
  await page.waitForTimeout(200);

  const now = Date.now();
  await daemon.emit("agent:item_upsert", {
    id: "align-user",
    sessionId: session.id,
    taskId: "t-align",
    role: "user",
    msgType: "userMessage",
    createdAt: now - 2000,
    content: { text: "请输出对齐校验表格" },
  });
  await daemon.emit("agent:item_upsert", {
    id: "align-answer",
    sessionId: session.id,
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

  await expect(page.locator("main table")).toBeVisible();

  for (const width of [1360, 1440, 1100, 960]) {
    await page.setViewportSize({ width, height: 960 });
    await page.waitForTimeout(60);
    const geometry = await page.evaluate(() => {
      const timeline = document
        .querySelector("main .chat-content.relative")!
        .getBoundingClientRect();
      const tableBox = document
        .querySelector("main table")!
        .parentElement!.getBoundingClientRect();
      const composer = document
        .querySelector('textarea[placeholder="和 Orbit 一起工作"]')!
        .closest(".chat-content")!
        .getBoundingClientRect();
      const scroller = document.querySelector("main .overflow-y-auto")!;
      return {
        timelineRightDiff: timeline.right - composer.right,
        tableRightDiff: tableBox.right - composer.right,
        leftDiff: timeline.left - composer.left,
        overflow: scroller.scrollWidth > scroller.clientWidth,
      };
    });
    expect(Math.abs(geometry.timelineRightDiff)).toBeLessThan(1);
    expect(Math.abs(geometry.tableRightDiff)).toBeLessThan(1);
    expect(Math.abs(geometry.leftDiff)).toBeLessThan(1);
    expect(geometry.overflow).toBe(false);
  }
});
