import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import {
  noProxyMatches,
  readResponseText,
  resolveProxy,
  transportRequest,
  TransportError,
} from "./transport";

const roots: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function listen(server: http.Server | https.Server): Promise<number> {
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
  );
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("proxy resolution", () => {
  const env = {
    HTTPS_PROXY: "http://env-proxy:8080",
    HTTP_PROXY: "http://env-http:8080",
    NO_PROXY: "localhost,.internal.example,::1,10.0.0.0/8,*.wild.example",
  };

  it("prefers explicit proxy over environment and system, and honours NO_PROXY", () => {
    const target = new URL("https://api.example.com/v1/responses");
    expect(
      resolveProxy(target, { proxy: "http://explicit:9000", systemProxy: "http://sys:1" }, env)?.hostname,
    ).toBe("explicit");
    expect(resolveProxy(target, { systemProxy: "http://sys:1" }, env)?.hostname).toBe("env-proxy");
    expect(resolveProxy(target, { systemProxy: "http://sys:1" }, {})?.hostname).toBe("sys");
    expect(resolveProxy(target, { systemProxy: null }, {})).toBeNull();
    // HTTP targets use HTTP_PROXY.
    expect(
      resolveProxy(new URL("http://api.example.com/v1"), {}, env)?.hostname,
    ).toBe("env-http");
  });

  it("matches loopback, IPv6, suffix, wildcard and CIDR NO_PROXY entries", () => {
    expect(noProxyMatches(new URL("http://localhost:3000"), env.NO_PROXY, env)).toBe(true);
    expect(noProxyMatches(new URL("http://[::1]:8080/"), env.NO_PROXY, env)).toBe(true);
    expect(noProxyMatches(new URL("https://a.internal.example/x"), env.NO_PROXY, env)).toBe(true);
    expect(noProxyMatches(new URL("https://x.wild.example/"), env.NO_PROXY, env)).toBe(true);
    expect(noProxyMatches(new URL("http://10.2.3.4/"), env.NO_PROXY, env)).toBe(true);
    expect(noProxyMatches(new URL("http://11.2.3.4/"), env.NO_PROXY, env)).toBe(false);
    expect(noProxyMatches(new URL("https://api.example.com/"), env.NO_PROXY, env)).toBe(false);
    expect(noProxyMatches(new URL("http://anything/"), ["*"], {})).toBe(true);
    expect(noProxyMatches(new URL("http://127.0.0.1:1234/"), ["127.0.0.1:1234"], {})).toBe(true);
    expect(noProxyMatches(new URL("http://127.0.0.1:9999/"), ["127.0.0.1:1234"], {})).toBe(false);
  });
});

describe("transport requests", () => {
  it("routes HTTP through an explicit proxy with authentication", async () => {
    const target = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("target ok");
    });
    const targetPort = await listen(target);
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const proxy = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: req.headers["proxy-authorization"] as string | undefined });
      const upstream = http.request(
        {
          hostname: "127.0.0.1",
          port: targetPort,
          path: new URL(req.url ?? "/").pathname,
          method: req.method,
          headers: req.headers,
        },
        (response) => {
          res.writeHead(response.statusCode ?? 500, response.headers);
          response.pipe(res);
        },
      );
      req.pipe(upstream);
    });
    const proxyPort = await listen(proxy);
    const response = await transportRequest({
      url: `http://127.0.0.1:${targetPort}/hello`,
      method: "GET",
      transport: {
        proxy: `http://user:pass@127.0.0.1:${proxyPort}`,
      },
      env: {},
    });
    expect(response.status).toBe(200);
    expect(await readResponseText(response.body)).toBe("target ok");
    expect(seen[0].url).toContain("http://127.0.0.1:");
    expect(seen[0].auth).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`);
  });

  it("tunnels HTTPS via CONNECT with a custom CA and rejects untrusted TLS", async () => {
    const dir = tempDir("orbit-tls-");
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ], { stdio: "ignore" });
    const cert = fs.readFileSync(certPath, "utf8");
    const httpsServer = https.createServer(
      { key: fs.readFileSync(keyPath), cert },
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("secure ok");
      },
    );
    const targetPort = await listen(httpsServer);
    const proxy = http.createServer();
    proxy.on("connect", (req, clientSocket, head) => {
      const [host, port] = String(req.url ?? "").split(":");
      const upstream = net.connect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    const proxyPort = await listen(proxy);
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    const ok = await transportRequest({
      url: `https://127.0.0.1:${targetPort}/secure`,
      method: "GET",
      transport: { proxy: proxyUrl, caCert: cert },
      env: {},
    });
    expect(ok.status).toBe(200);
    expect(await readResponseText(ok.body)).toBe("secure ok");
    await expect(
      transportRequest({
        url: `https://127.0.0.1:${targetPort}/secure`,
        method: "GET",
        transport: { proxy: proxyUrl },
        env: {},
      }),
    ).rejects.toMatchObject({ kind: "tls" });
  });

  it("drops authorization when redirecting cross-origin but keeps it same-origin", async () => {
    let sameOriginAuth: string | undefined;
    let crossOriginAuth: string | undefined;
    const target = http.createServer((req, res) => {
      if (req.url === "/same") {
        sameOriginAuth = req.headers.authorization;
        res.writeHead(200);
        res.end("same");
        return;
      }
      res.writeHead(302, { Location: `/same` });
      res.end();
    });
    const targetPort = await listen(target);
    const other = http.createServer((req, res) => {
      crossOriginAuth = req.headers.authorization;
      res.writeHead(200);
      res.end("other");
    });
    const otherPort = await listen(other);
    const redirectToOther = http.createServer((_req, res) => {
      res.writeHead(307, { Location: `http://127.0.0.1:${otherPort}/` });
      res.end();
    });
    const redirectPort = await listen(redirectToOther);
    const sameResp = await transportRequest({
      url: `http://127.0.0.1:${targetPort}/start`,
      method: "GET",
      headers: { Authorization: "Bearer secret" },
      env: {},
    });
    expect(await readResponseText(sameResp.body)).toBe("same");
    expect(sameOriginAuth).toBe("Bearer secret");
    const crossResp = await transportRequest({
      url: `http://127.0.0.1:${redirectPort}/`,
      method: "GET",
      headers: { Authorization: "Bearer secret" },
      env: {},
    });
    expect(await readResponseText(crossResp.body)).toBe("other");
    expect(crossOriginAuth).toBeUndefined();
  });

  it("supports abort and first-byte timeouts", async () => {
    const hanging = net.createServer((socket) => {
      socket.on("data", () => {});
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", () => resolve()));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          hanging.close(() => resolve());
        }),
    );
    const port = (hanging.address() as AddressInfo).port;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      transportRequest({
        url: `http://127.0.0.1:${port}/`,
        method: "POST",
        body: "{}",
        signal: controller.signal,
        env: {},
      }),
    ).rejects.toMatchObject({ kind: "aborted" });
    await expect(
      transportRequest({
        url: `http://127.0.0.1:${port}/`,
        method: "POST",
        body: "{}",
        firstByteTimeoutMs: 50,
        env: {},
      }),
    ).rejects.toBeInstanceOf(TransportError);
  });
});
