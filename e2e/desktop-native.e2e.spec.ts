import { expect, test } from "./helpers/fixtures";

interface NativeMockCall {
  method: "openExternal" | "fileAction";
  value: unknown;
}

test("浏览器注入 Electron 原生 mock 时消息链接走原生桥", async ({
  page,
  daemon,
}) => {
  const workspace = await daemon.seedWorkspace("orbit");
  const session = await daemon.seedSession(workspace.id, "初始研发会话");
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__NATIVE_MOCK_CALLS__ = [];
    w.orbitDesktopNative = {
      pickDirectory: async () => null,
      pickFiles: async () => [],
      openExternal: async (url: string) => {
        (w.__NATIVE_MOCK_CALLS__ as NativeMockCall[]).push({
          method: "openExternal",
          value: url,
        });
      },
      fileAction: async (input: unknown) => {
        (w.__NATIVE_MOCK_CALLS__ as NativeMockCall[]).push({
          method: "fileAction",
          value: input,
        });
        return null;
      },
      getPathForFile: () => "",
    };
  });
  await page.goto("/");
  await expect(page.getByText("初始研发会话").first()).toBeVisible();
  await daemon.emit("agent:item_upsert", {
    id: "native-link-msg",
    nativeItemId: null,
    sessionId: session.id,
    taskId: null,
    seq: 1,
    role: "assistant",
    msgType: "text",
    createdAt: Date.now(),
    content: {
      text: "[网页](https://example.com/report) [文件](</tmp/中文 文件.pdf>) [锚点](#section)",
      orbitStatus: "completed",
    },
  });

  await page.getByRole("link", { name: "网页", exact: true }).click();
  await page.getByRole("link", { name: "文件", exact: true }).click();
  await page.getByRole("link", { name: "锚点", exact: true }).click();
  await page.waitForTimeout(200);

  const calls = await page.evaluate(
    () => (window as unknown as { __NATIVE_MOCK_CALLS__: NativeMockCall[] }).__NATIVE_MOCK_CALLS__,
  );
  expect(calls).toEqual([
    { method: "openExternal", value: "https://example.com/report" },
    {
      method: "fileAction",
      value: { path: "/tmp/中文 文件.pdf", workspaceId: workspace.id, action: "open" },
    },
  ]);
});
