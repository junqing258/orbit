import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildAgentInstructions,
  StaticServerManager,
  type StaticServerConfig,
} from "./manager";
import {
  clearSites,
  deleteSite,
  listSites,
  publishLocalPath,
} from "./catalog";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function config(rootDir: string, extra: Partial<StaticServerConfig> = {}): StaticServerConfig {
  return {
    enabled: true,
    bindLan: false,
    port: 0,
    rootDir,
    hostOverride: "127.0.0.1",
    autoInjectPrompt: true,
    ...extra,
  };
}

describe("static site catalog", () => {
  it("lists, publishes and deletes sites safely", () => {
    const root = tempDir("orbit-catalog-");
    const source = tempDir("orbit-catalog-src-");
    fs.mkdirSync(path.join(root, "dashboard"));
    fs.writeFileSync(path.join(root, "dashboard/index.html"), "<h1>Hi</h1>");
    fs.writeFileSync(path.join(root, ".orbit-server.json"), "{}");
    fs.writeFileSync(path.join(source, "Sales Report.html"), "<html>report</html>");

    const sites = listSites(root, "http://192.168.1.10:18420");
    expect(sites).toHaveLength(1);
    expect(sites[0].slug).toBe("dashboard");
    expect(sites[0].url).toBe("http://192.168.1.10:18420/dashboard/");

    const published = publishLocalPath(
      root,
      path.join(source, "Sales Report.html"),
      "http://192.168.1.10:18420",
    );
    expect(published.slug.startsWith("sales-report-")).toBe(true);
    expect(published.url.startsWith("http://192.168.1.10:18420/sales-report-")).toBe(true);
    expect(published.url.endsWith("/")).toBe(true);

    expect(() => deleteSite(root, "../escape")).toThrow();
    expect(() => deleteSite(root, ".orbit-server.json")).toThrow();
    deleteSite(root, published.slug);
    expect(listSites(root, "http://192.168.1.10:18420")).toHaveLength(1);
    expect(clearSites(root)).toBe(1);
    expect(fs.existsSync(path.join(root, ".orbit-server.json"))).toBe(true);
  });
});

describe("StaticServerManager", () => {
  it("serves pages, redirects directories, and blocks hidden or escaped paths", async () => {
    const root = tempDir("orbit-static-server-");
    const outside = tempDir("orbit-static-outside-");
    fs.mkdirSync(path.join(root, "report"));
    fs.writeFileSync(path.join(root, "report/index.html"), "<h1>中文报表</h1>");
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");
    if (process.platform !== "win32") {
      fs.symlinkSync(
        path.join(outside, "secret.txt"),
        path.join(root, "report/leak.txt"),
      );
    }

    const manager = new StaticServerManager(config(root));
    const status = await manager.applyConfig(config(root));
    expect(status.running).toBe(true);
    expect(status.port).not.toBeNull();
    expect(status.baseUrl).toBe(`http://127.0.0.1:${status.port}`);
    expect(status.rootDir).toBe(fs.realpathSync.native(root));
    expect(fs.existsSync(path.join(root, ".orbit-server.json"))).toBe(true);
    const base = `http://127.0.0.1:${status.port}`;

    const rootResponse = await fetch(`${base}/`);
    expect(rootResponse.status).toBe(200);
    expect(await rootResponse.text()).toContain("Orbit 静态预览服务运行中");

    const redirect = await fetch(`${base}/report`, { redirect: "manual" });
    expect([301, 302, 307, 308]).toContain(redirect.status);
    expect(redirect.headers.get("location")).toBe("/report/");

    const page = await fetch(`${base}/report/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(await page.text()).toContain("<h1>中文报表</h1>");

    const head = await fetch(`${base}/report/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(Buffer.byteLength("<h1>中文报表</h1>")));
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");

    expect((await fetch(`${base}/.env`)).status).toBe(404);
    expect((await fetch(`${base}/%2e%2e/etc/passwd`)).status).toBe(404);
    if (process.platform !== "win32") {
      expect((await fetch(`${base}/report/leak.txt`)).status).toBe(404);
    }
    expect((await fetch(`${base}/report/`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/missing.html`)).status).toBe(404);

    const context = await manager.agentContext();
    expect(context?.envOverrides.ORBIT_STATIC_BASE_URL).toBe(base);

    await manager.shutdown();
    expect((await manager.status()).running).toBe(false);
  });

  it("falls back when the preferred port is occupied", async () => {
    const net = await import("node:net");
    const occupied = net.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const port = (occupied.address() as import("node:net").AddressInfo).port;
    const root = tempDir("orbit-static-port-");
    const manager = new StaticServerManager(config(root, { port }));
    const status = await manager.applyConfig(config(root, { port }));
    expect(status.running).toBe(true);
    expect(status.port).not.toBe(port);
    await manager.shutdown();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  });

  it("publishes sites and exposes new URLs through the manager", async () => {
    const root = tempDir("orbit-static-publish-");
    const source = tempDir("orbit-static-source-");
    fs.writeFileSync(path.join(source, "report.html"), "<h1>report</h1>");
    const manager = new StaticServerManager(config(root));
    await manager.applyConfig(config(root));
    const entry = await manager.publishLocalPath(path.join(source, "report.html"));
    expect(entry.url).toContain(`http://127.0.0.1:${(await manager.status()).port}`);
    expect((await manager.listSites()).some((site) => site.slug === entry.slug)).toBe(true);
    await manager.deleteSite(entry.slug);
    expect((await manager.listSites()).some((site) => site.slug === entry.slug)).toBe(false);
    await manager.shutdown();
  });

  it("builds the developer instructions", () => {
    const instructions = buildAgentInstructions(
      "/tmp/sites",
      "http://192.168.1.2:18420",
      true,
    );
    expect(instructions).toContain("LAN");
    expect(instructions).toContain("/tmp/sites/<short-ascii-slug>/");
    expect(instructions).toContain("http://192.168.1.2:18420/<short-ascii-slug>/");
  });
});
