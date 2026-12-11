import { expect, test } from "./helpers/fixtures";

test("左侧菜单会话归属到项目中，支持多项目切换、折叠、展开显示与项目菜单操作", async ({
  page,
  daemon,
}) => {
  const orbit = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(orbit.id, "初始研发会话");
  const dove = await daemon.seedWorkspace("dove");
  for (let i = 1; i <= 6; i++) {
    await daemon.seedSession(dove.id, `新会话 #${i}`);
  }
  const picked = daemon.makeDirectory("eagle");
  await page.addInitScript(
    (directory: string) => {
      (window as unknown as Record<string, unknown>).__ORBIT_TEST_PICK__ = {
        directory,
      };
    },
    picked,
  );
  await page.goto("/");

  const sidebar = page.locator("aside");
  await expect(sidebar.getByText("项目 (2)")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "初始研发会话", exact: true })).toBeVisible();

  // Add a third project through the injected test picker.
  await sidebar.getByRole("button", { name: "添加本地项目" }).click();
  await expect(sidebar.getByText("项目 (3)")).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "eagle", exact: true })).toBeVisible();

  // dove has 6 sessions: only 5 visible by default + "展开显示" button.
  await expect(sidebar.getByRole("button", { name: "新会话 #6", exact: true })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "新会话 #2", exact: true })).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "新会话 #1", exact: true })).toBeHidden();
  const expandBtn = sidebar.getByRole("button", { name: "展开显示 dove 的更多会话" });
  await expect(expandBtn).toBeVisible();

  // Open project menu on "dove" and verify items.
  const doveRow = sidebar.getByRole("button", { name: "dove", exact: true });
  await doveRow.hover();
  await sidebar.getByRole("button", { name: "项目操作 dove" }).click();
  const menu = page.getByRole("menu", { name: "项目菜单 dove" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "置顶" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "编辑" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "在 Finder 中显示" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "归档聊天" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "移除项目" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sidebar-project-menu.png") });

  // Rename project "dove" -> "dove-video".
  await menu.getByRole("menuitem", { name: "编辑" }).click();
  await page.getByRole("textbox", { name: "项目名称" }).fill("dove-video");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(sidebar.getByRole("button", { name: "dove-video", exact: true })).toBeVisible();

  // Expand all sessions in "dove-video".
  await sidebar.getByRole("button", { name: "展开显示 dove-video 的更多会话" }).click();
  await expect(sidebar.getByRole("button", { name: "新会话 #1", exact: true })).toBeVisible();

  // Click session in "orbit" switches both active workspace and active session.
  await sidebar.getByRole("button", { name: "初始研发会话", exact: true }).click();
  await expect(page.locator("main header h1")).toHaveText("初始研发会话");
  await expect(page.getByRole("button", { name: "项目：orbit" })).toBeVisible();

  // Collapse "dove-video" without changing active session in "orbit".
  await sidebar.getByRole("button", { name: "dove-video", exact: true }).click();
  await expect(sidebar.getByRole("button", { name: "新会话 #6", exact: true })).toBeHidden();
  await expect(page.locator("main header h1")).toHaveText("初始研发会话");
});
