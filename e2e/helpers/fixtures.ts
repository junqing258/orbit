import { test as base } from "@playwright/test";
import { startDaemon, type E2EDaemon } from "./daemon";

export { expect } from "@playwright/test";
export type { E2EDaemon } from "./daemon";

/**
 * Waits until the page's initial reconnect hydration has settled.
 *
 * The first `stream:ready` makes the app restore server state (including
 * `approval_list_pending`). React StrictMode can mount the event subscription
 * twice in development, so require a quiet period with no new hydration
 * instead of waiting for a single response.
 */
export async function waitForHydration(daemon: E2EDaemon): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastCount = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const count = (await daemon.commands()).filter(
      (command) => command.cmd === "approval_list_pending",
    ).length;
    if (count === lastCount) {
      if (count > 0 && Date.now() - stableSince >= 400) return;
    } else {
      lastCount = count;
      stableSince = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待后端初始 hydration 完成超时");
}

/**
 * 每个用例启动一个独立的 Orbit 后端：独立临时 HOME、数据目录、空闲端口和随机令牌。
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
