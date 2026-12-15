import type { Page } from "@playwright/test";
import { expect, test } from "./helpers/fixtures";

async function openSessionMenu(page: Page, title: string) {
  const row = page.locator("aside").getByRole("button", { name: title, exact: true });
  await row.click({ button: "right", position: { x: 64, y: 16 } });
  return page.getByRole("menu", { name: `会话操作 ${title}` });
}

test("会话菜单支持重命名、归档、恢复和确认删除", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await daemon.seedMessages(session.id, 2, "历史压测消息");
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  const firstMessage = page.getByText("历史压测消息 #1", { exact: true });
  await expect(firstMessage).toBeVisible();

  const sidebar = page.locator("aside");
  let menu = await openSessionMenu(page, "初始研发会话");
  await expect(menu.getByRole("menuitem", { name: "重命名" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("session-menu.png") });

  await menu.getByRole("menuitem", { name: "重命名" }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("项目方案审核");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("项目方案审核");

  menu = await openSessionMenu(page, "项目方案审核");
  await menu.getByRole("menuitem", { name: "归档", exact: true }).click();
  await page.getByRole("button", { name: "归档会话", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "项目方案审核", exact: true })).toBeHidden();
  await sidebar.getByRole("button", { name: "已归档", exact: true }).click();
  await sidebar.getByRole("button", { name: "项目方案审核", exact: true }).click();
  await expect(page.getByPlaceholder("此会话已归档，恢复后可继续聊天")).toBeDisabled();

  menu = await openSessionMenu(page, "项目方案审核");
  await menu.getByRole("menuitem", { name: "恢复会话" }).click();
  await page.getByRole("button", { name: "恢复会话", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await sidebar.getByRole("button", { name: "返回会话" }).click();
  await expect(page.getByPlaceholder("和 Orbit 一起工作")).toBeEnabled();

  menu = await openSessionMenu(page, "项目方案审核");
  await menu.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "项目方案审核", exact: true })).toBeVisible();

  menu = await openSessionMenu(page, "项目方案审核");
  await menu.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("button", { name: "删除会话", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(sidebar.getByText("项目方案审核", { exact: true })).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("Orbit 工作台");
  await expect(firstMessage).toBeHidden();
});

test("会话列表支持右击打开菜单且不切换当前会话", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");
  const sidebar = page.locator("aside");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();

  // Create a second session so we can verify right-clicking an inactive row doesn't switch active session
  await sidebar.getByRole("button", { name: "新建会话" }).click();
  await expect(page.locator("main header h1")).toHaveText("新会话");

  const initialRow = sidebar.getByRole("button", { name: "初始研发会话", exact: true });
  await initialRow.click({ button: "right", position: { x: 64, y: 16 } });
  const menu = page.getByRole("menu", { name: "会话操作 初始研发会话" });
  await expect(menu).toBeVisible();
  // Active session stays on the newly created session
  await expect(page.locator("main header h1")).toHaveText("新会话");

  // Menu is anchored near the right-click pointer position rather than far away
  const rowBox = await initialRow.boundingBox();
  const menuBox = await menu.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(Math.abs(menuBox!.x - (rowBox!.x + 64))).toBeLessThan(20);
  expect(Math.abs(menuBox!.y - (rowBox!.y + 16))).toBeLessThan(20);

  // Right-clicking another row switches the open menu cleanly
  const newRow = sidebar.getByRole("button", { name: "新会话", exact: true });
  await newRow.click({ button: "right", position: { x: 48, y: 16 } });
  await expect(page.getByRole("menu", { name: "会话操作 初始研发会话" })).toBeHidden();
  await expect(page.getByRole("menu", { name: "会话操作 新会话" })).toBeVisible();

  // Rename via right-click menu
  await page.getByRole("menuitem", { name: "重命名" }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("右键重命名会话");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("右键重命名会话");
  await expect(sidebar.getByRole("button", { name: "右键重命名会话", exact: true })).toBeVisible();
});
