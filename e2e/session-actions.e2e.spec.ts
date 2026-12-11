import { expect, test } from "@playwright/test";
import { installOrbitTauriE2E } from "./helpers/tauriBridge";

test("会话菜单支持重命名、归档、恢复和确认删除", async ({ page }) => {
  await installOrbitTauriE2E(page, { seedMessageCount: 2 });
  await page.goto("/");
  const sidebar = page.locator("aside");
  const firstMessage = page.getByText("历史压测消息 #1 — 用于验证虚拟滚动性能", { exact: true });
  await expect(firstMessage).toBeVisible();
  await sidebar.getByRole("button", { name: "会话菜单 初始研发会话" }).click();
  await expect(page.getByRole("menuitem", { name: "重命名" })).toBeVisible();
  // Clicking the ellipsis must anchor to the actual button, not the viewport origin.
  const triggerBox = await sidebar.getByRole("button", { name: "会话菜单 初始研发会话" }).boundingBox();
  const menuBox = await page.getByRole("menu").boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(Math.abs(menuBox!.x - (triggerBox!.x + triggerBox!.width + 8))).toBeLessThan(2);
  expect(Math.abs(menuBox!.y - triggerBox!.y)).toBeLessThan(2);
  await page.screenshot({ path: test.info().outputPath("session-menu.png") });
  await page.getByRole("menuitem", { name: "重命名" }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("项目方案审核");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("项目方案审核");
  await sidebar.getByRole("button", { name: "会话菜单 项目方案审核" }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await page.getByRole("button", { name: "归档会话", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "项目方案审核", exact: true })).toBeHidden();
  await sidebar.getByRole("button", { name: "已归档", exact: true }).click();
  await sidebar.getByRole("button", { name: "项目方案审核", exact: true }).click();
  await expect(page.getByPlaceholder("此会话已归档，恢复后可继续聊天")).toBeDisabled();
  await sidebar.getByRole("button", { name: "会话菜单 项目方案审核" }).click();
  await page.getByRole("menuitem", { name: "恢复会话" }).click();
  await page.getByRole("button", { name: "恢复会话", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await sidebar.getByRole("button", { name: "返回会话" }).click();
  await expect(page.getByPlaceholder("和 Codex 一起工作")).toBeEnabled();
  await sidebar.getByRole("button", { name: "会话菜单 项目方案审核" }).click();
  await page.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "项目方案审核", exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: "会话菜单 项目方案审核" }).click();
  await page.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("button", { name: "删除会话", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(sidebar.getByText("项目方案审核", { exact: true })).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("Orbit 工作台");
  await expect(firstMessage).toBeHidden();
});

test("会话列表支持右击打开菜单且不切换当前会话", async ({ page }) => {
  await installOrbitTauriE2E(page, { seedMessageCount: 2 });
  await page.goto("/");
  const sidebar = page.locator("aside");
  await expect(page.getByText("历史压测消息 #1 — 用于验证虚拟滚动性能", { exact: true })).toBeVisible();

  // Create a second session so we can verify right-clicking an inactive row doesn't switch active session
  await sidebar.getByRole("button", { name: "新建会话" }).click();
  await expect(page.locator("main header h1")).toHaveText("新会话 #2");

  const initialRow = sidebar.getByRole("button", { name: "初始研发会话", exact: true });
  await initialRow.click({ button: "right", position: { x: 64, y: 16 } });
  const menu = page.getByRole("menu", { name: "会话操作 初始研发会话" });
  await expect(menu).toBeVisible();
  // Active session stays on the newly created session
  await expect(page.locator("main header h1")).toHaveText("新会话 #2");

  // Menu is anchored near the right-click pointer position rather than far away
  const rowBox = await initialRow.boundingBox();
  const menuBox = await menu.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(Math.abs(menuBox!.x - (rowBox!.x + 64))).toBeLessThan(20);
  expect(Math.abs(menuBox!.y - (rowBox!.y + 16))).toBeLessThan(20);

  // Right-clicking another row switches the open menu cleanly
  const newRow = sidebar.getByRole("button", { name: "新会话 #2", exact: true });
  await newRow.click({ button: "right", position: { x: 48, y: 16 } });
  await expect(page.getByRole("menu", { name: "会话操作 初始研发会话" })).toBeHidden();
  await expect(page.getByRole("menu", { name: "会话操作 新会话 #2" })).toBeVisible();

  // Rename via right-click menu
  await page.getByRole("menuitem", { name: "重命名" }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("右键重命名会话");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("右键重命名会话");
  await expect(sidebar.getByRole("button", { name: "右键重命名会话", exact: true })).toBeVisible();
});
