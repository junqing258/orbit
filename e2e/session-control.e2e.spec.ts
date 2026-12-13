import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MessageItem } from "../src/lib/ipc/types";
import { expect, test } from "./helpers/fixtures";

test("普通消息只触发一轮模型调用，不产生额外的管理请求", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  const reply = "当前项目有 1 个未归档会话";
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.getByPlaceholder("和 Codex 一起工作").fill(`[REPLY]${reply}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "待发送消息队列" })).toBeHidden();
  const commands = await daemon.commands();
  expect(commands.filter((c) => c.cmd === "agent_send_turn")).toHaveLength(1);
});

test("回车后立即发送，不等待模型完成响应", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("[DELAY] 检查发送响应速度");
  await input.press("Enter");
  await expect(input).toHaveValue("", { timeout: 300 });
  await expect(page.getByLabel("用户消息")).toContainText("检查发送响应速度", {
    timeout: 300,
  });
  const commands = await daemon.commands();
  expect(commands.filter((c) => c.cmd === "agent_send_turn")).toHaveLength(1);
  await input.fill("下一条草稿");
  await expect(page.getByText("Hello from mock Codex!", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("下一条草稿");
  await expect(page.getByLabel("用户消息")).toHaveCount(1);
});

test("主会话展示自动回报与汇总，隐藏内部结果数据", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.waitForTimeout(200);
  const now = Date.now();
  await daemon.emit("agent:item_upsert", {
    id: "auto-report",
    sessionId: session.id,
    taskId: "summary-task",
    nativeItemId: null,
    seq: 1,
    role: "user",
    msgType: "text",
    content: {
      text: "INTERNAL_WORKER_RESULT_JSON",
      orbitTaskReportId: "worker-task",
      orbitDisplayText: "收到任务会话的执行结果，正在主会话汇总。",
    },
    createdAt: now,
  });
  await daemon.emit("agent:item_upsert", {
    id: "auto-summary",
    sessionId: session.id,
    taskId: "summary-task",
    nativeItemId: null,
    seq: 2,
    role: "assistant",
    msgType: "text",
    content: {
      text: "任务会话已完成修复，3 项测试通过。",
      phase: "final_answer",
      orbitStatus: "completed",
    },
    createdAt: now + 1,
  });
  await daemon.emit("task:status_changed", {
    sessionId: session.id,
    taskId: "summary-task",
    status: "completed",
    errorMessage: null,
  });
  await expect(page.getByLabel("自动任务回报")).toContainText("自动回报");
  await expect(
    page.getByText("任务会话已完成修复，3 项测试通过。", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("INTERNAL_WORKER_RESULT_JSON", { exact: true }),
  ).toBeHidden();
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
});

test("任务真实完成后自动汇总回主会话，后端重启也不会重复回报", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("task-report");
  const parent = await daemon.seedSession(workspace.id, "汇总主会话");
  const worker = await daemon.seedSession(workspace.id, "独立任务会话");
  // Only seed the relationship in this test's isolated database. Completion,
  // report dispatch and summary generation all go through the real backend.
  const db = new DatabaseSync(path.join(daemon.dataDir, "orbit.db"));
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO bot_task_sessions (session_id, parent_session_id) VALUES (?, ?)").run(worker.id, parent.id);
  } finally {
    db.close();
  }
  await page.goto("/");
  await page.locator("aside").getByRole("button", { name: "汇总主会话", exact: true }).click();
  await expect(page.locator("main header h1")).toHaveText("汇总主会话");

  const execution = await daemon.rpc<{ taskId: string }>("agent_send_turn", {
    input: { sessionId: worker.id, prompt: "完成独立任务并报告验证结果", providerId: null },
  });
  await expect(page.getByLabel("自动任务回报")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Hello from mock Codex!", { exact: true })).toBeVisible();
  const messages = () => daemon.rpc<MessageItem[]>("session_get_messages", { sessionId: parent.id, limit: 1000 });
  await expect.poll(async () => {
    const history = await messages();
    const receipt = history.find(item => item.content.orbitTaskReportId === execution.taskId);
    return Boolean(receipt && history.some(item => item.role === "assistant" && item.taskId === receipt.taskId));
  }).toBe(true);
  await expect.poll(async () => (await daemon.rpc<Array<{ id: string; status: string }>>("session_list", { workspaceId: workspace.id, includeArchived: true })).find(item => item.id === parent.id)?.status).toBe("idle");
  const history = await messages();
  const reports = history.filter(item => item.content.orbitTaskReportId === execution.taskId);
  expect(reports).toHaveLength(1);
  expect(reports[0].content.text).toContain(worker.id);
  expect(reports[0].content.text).toContain("Hello from mock Codex!");
  expect(history.some(item => item.role === "assistant" && item.taskId === reports[0].taskId)).toBe(true);
  await expect(page.locator("main header h1")).toHaveText("汇总主会话");

  await daemon.restart();
  const next = await daemon.rpc<{ taskId: string }>("agent_send_turn", {
    input: { sessionId: parent.id, prompt: "普通后续消息", providerId: null },
  });
  await expect.poll(async () => (await messages()).some(item => item.role === "assistant" && item.taskId === next.taskId), { timeout: 15_000 }).toBe(true);
  expect((await messages()).filter(item => item.content.orbitTaskReportId === execution.taskId)).toHaveLength(1);
});
