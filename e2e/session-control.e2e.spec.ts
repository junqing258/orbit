import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("桌面自然语言管理请求仅进入当前会话的一轮模型调用", async ({ page }) => {
  const query = "用内置工具获取，项目有几个会话";
  const reply = "当前项目有 1 个未归档会话";
  await installOrbitTauriE2E(page, {
    sessionToolReply: reply,
  });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.getByPlaceholder("和 Codex 一起工作").fill(query);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "待发送消息队列" })).toBeHidden();
  const commands = await page.evaluate(() => (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{ cmd: string }> } }).__ORBIT_E2E__.getCommandLog());
  expect(commands.some(c => c.cmd === "agent_control")).toBe(false);
  expect(commands.filter(c => c.cmd === "agent_send_turn")).toHaveLength(1);
});

test("回车后立即发送，不等待两秒的会话启动响应", async ({ page }) => {
  await installOrbitTauriE2E(page, { sendTurnDelayMs: 2000 });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  const input = page.getByPlaceholder("和 Codex 一起工作");
  await input.fill("检查发送响应速度");
  await input.press("Enter");
  await expect(input).toHaveValue("", { timeout: 300 });
  await expect(page.getByLabel("用户消息")).toContainText("检查发送响应速度", { timeout: 300 });
  const commands = await page.evaluate(() => (window as unknown as { __ORBIT_E2E__: { getCommandLog: () => Array<{ cmd: string }> } }).__ORBIT_E2E__.getCommandLog());
  expect(commands.filter(c => c.cmd === "agent_send_turn")).toHaveLength(1);
  await input.fill("下一条草稿");
  await expect(page.getByRole("heading", { name: "诊断结果" })).toBeVisible();
  await expect(input).toHaveValue("下一条草稿");
  await expect(page.getByLabel("用户消息")).toHaveCount(1);
});

test("主会话展示自动回报与汇总，隐藏内部结果数据", async ({ page }) => {
  await installOrbitTauriE2E(page);
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await page.evaluate(() => {
    const api = (window as unknown as { __ORBIT_E2E__: { emitEvent: (name: string, payload: unknown) => void } }).__ORBIT_E2E__;
    const now = Date.now();
    api.emitEvent("agent:item_upsert", { id: "auto-report", sessionId: "sess-initial", taskId: "summary-task", nativeItemId: null, seq: 1, role: "user", msgType: "text",
      content: { text: "INTERNAL_WORKER_RESULT_JSON", orbitTaskReportId: "worker-task", orbitDisplayText: "收到任务会话的执行结果，正在主会话汇总。" }, createdAt: now });
    api.emitEvent("agent:item_upsert", { id: "auto-summary", sessionId: "sess-initial", taskId: "summary-task", nativeItemId: null, seq: 2, role: "assistant", msgType: "text",
      content: { text: "任务会话已完成修复，3 项测试通过。", phase: "final_answer", orbitStatus: "completed" }, createdAt: now + 1 });
    api.emitEvent("task:status_changed", { sessionId: "sess-initial", taskId: "summary-task", status: "completed", errorMessage: null });
  });
  await expect(page.getByLabel("自动任务回报")).toContainText("自动回报");
  await expect(page.getByText("任务会话已完成修复，3 项测试通过。", { exact: true })).toBeVisible();
  await expect(page.getByText("INTERNAL_WORKER_RESULT_JSON", { exact: true })).toBeHidden();
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
});
