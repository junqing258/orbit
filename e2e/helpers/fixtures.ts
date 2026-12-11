import { test as base } from "@playwright/test";
import { startDaemon, type E2EDaemon } from "./daemon";

export { expect } from "@playwright/test";
export type { E2EDaemon } from "./daemon";

/**
 * 每个用例启动一个独立的 orbit-daemon：独立临时 HOME、数据目录、空闲端口和随机令牌。
 * 页面在加载前注入连接信息，前端会通过 HTTP/WebSocket 直接连真实后端。
 */
export const test = base.extend<{ daemon: E2EDaemon }>({
  daemon: async ({}, use) => {
    const daemon = await startDaemon();
    try {
      await use(daemon);
    } finally {
      await daemon.stop();
    }
  },
  page: async ({ page, daemon }, use) => {
    await page.addInitScript(
      (connection: { url: string; token: string }) => {
        (window as unknown as Record<string, unknown>).__ORBIT_DAEMON__ =
          connection;
      },
      { url: daemon.url, token: daemon.token },
    );
    await use(page);
  },
});
