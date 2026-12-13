import { expect, test, waitForHydration } from "./helpers/fixtures";

test("首条消息自动命名会话，刷新后标题仍然保留", async ({ page, daemon }) => {
  const workspace = await daemon.seedWorkspace("orbit");
  await daemon.seedSession(workspace.id, "初始研发会话");
  await page.goto("/");

  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  // A reconnect hydration can replace the session list; let it settle before
  // creating a session so the new one is not dropped from the sidebar.
  await waitForHydration(daemon);
  await page.getByRole("button", { name: "新建会话" }).click();
  await page
    .getByPlaceholder("和 Codex 一起工作")
    .fill("审核 docs/ffmpeg-skill整合方案.md");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  await expect(
    page.locator("aside").getByText("审核 docs/ffmpeg-skill整合方案.md", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("main header h1")).toHaveText(
    "审核 docs/ffmpeg-skill整合方案.md",
  );

  // 标题由真实后端写入数据库，刷新页面后仍然存在。
  await page.reload();
  await expect(page.locator("main header h1")).toHaveText(
    "审核 docs/ffmpeg-skill整合方案.md",
  );
  await expect(
    page.locator("aside").getByText("审核 docs/ffmpeg-skill整合方案.md", { exact: true }),
  ).toBeVisible();
});
