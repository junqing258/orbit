import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const ROOT_STATUS_HTML =
  "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"/><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/><title>Orbit 静态预览服务</title><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#111}main{max-width:460px;padding:32px;border:1px solid #e5e5e5;border-radius:12px;background:#fff}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#555;font-size:14px;line-height:1.6}</style></head><body><main><h1>Orbit 静态预览服务运行中</h1><p>请使用 Agent 返回的完整页面链接访问对应静态页面（为保护局域网隐私，根目录默认不列出站点清单）。</p></main></body></html>";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".map": "application/json; charset=utf-8",
};

interface RunningServerOptions {
  rootDir: string;
  bindLan: boolean;
  preferredPort: number;
}

export class RunningStaticServer {
  readonly boundAddress: string;
  readonly port: number;
  readonly rootDir: string;
  private readonly server: http.Server;
  private readonly sockets = new Set<import("node:net").Socket>();

  private constructor(
    server: http.Server,
    rootDir: string,
    address: AddressInfo,
  ) {
    this.server = server;
    this.rootDir = rootDir;
    this.boundAddress = `${address.address}:${address.port}`;
    this.port = address.port;
  }

  static async start(options: RunningServerOptions): Promise<RunningStaticServer> {
    fs.mkdirSync(options.rootDir, { recursive: true });
    const canonicalRoot = fs.realpathSync.native(options.rootDir);
    const host = options.bindLan ? "0.0.0.0" : "127.0.0.1";
    const server = http.createServer((request, response) => {
      void handleRequest(canonicalRoot, request, response);
    });
    const sockets = new Set<import("node:net").Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    let address: AddressInfo;
    const listen = (port: number) =>
      new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const bound = server.address();
          if (!bound || typeof bound !== "object") {
            reject(new Error("failed to read static server address"));
            return;
          }
          resolve(bound);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });

    try {
      address = await listen(options.preferredPort);
    } catch (error) {
      if (options.preferredPort === 0) {
        throw new Error(`failed to bind HTTP listener: ${String(error)}`);
      }
      address = await bindWithFallback(listen, options.preferredPort);
    }

    const instance = new RunningStaticServer(server, canonicalRoot, address);
    for (const socket of sockets) instance.sockets.add(socket);
    return instance;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      // Node keeps the callback until all connections end; destroyed sockets
      // make that immediate.
    });
  }
}

async function bindWithFallback(
  listen: (port: number) => Promise<AddressInfo>,
  preferredPort: number,
): Promise<AddressInfo> {
  for (let offset = 0; offset <= 20; offset += 1) {
    const port = preferredPort + offset;
    if (port > 65_535) break;
    try {
      return await listen(port);
    } catch {
      // Try the next port.
    }
  }
  try {
    return await listen(0);
  } catch (error) {
    throw new Error(`failed to bind HTTP listener: ${String(error)}`);
  }
}

function contentTypeFor(filePath: string): string {
  return (
    MIME_TYPES[path.extname(filePath).toLowerCase()] ??
    "application/octet-stream"
  );
}

function decodeSegments(rawPath: string): string[] | null {
  const segments: string[] = [];
  for (const raw of rawPath.split("/")) {
    if (raw.length === 0) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      decoded.startsWith(".") ||
      decoded.includes("\\") ||
      decoded.includes("\u0000")
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
}

async function handleRequest(
  canonicalRoot: string,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Method Not Allowed");
    return;
  }
  let url: URL;
  try {
    url = new URL(request.url ?? "/", "http://localhost");
  } catch {
    response.writeHead(404).end();
    return;
  }
  const pathname = url.pathname;
  if (pathname === "/") {
    respondBody(response, request, 200, "text/html; charset=utf-8", ROOT_STATUS_HTML);
    return;
  }
  const segments = decodeSegments(pathname);
  if (!segments) {
    response.writeHead(404).end();
    return;
  }
  const candidate = path.join(canonicalRoot, ...segments);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    response.writeHead(404).end();
    return;
  }
  let canonicalCandidate: string;
  try {
    canonicalCandidate = fs.realpathSync.native(candidate);
  } catch {
    response.writeHead(404).end();
    return;
  }
  if (
    !canonicalCandidate.startsWith(canonicalRoot) ||
    canonicalCandidate === canonicalRoot
  ) {
    response.writeHead(404).end();
    return;
  }
  if (stat.isDirectory()) {
    if (!pathname.endsWith("/")) {
      response.writeHead(307, { Location: `${pathname}/` });
      response.end();
      return;
    }
    const indexHtml = path.join(canonicalCandidate, "index.html");
    const indexHtm = path.join(canonicalCandidate, "index.htm");
    let indexFile: string | null = null;
    if (isFile(indexHtml)) indexFile = indexHtml;
    else if (isFile(indexHtm)) indexFile = indexHtm;
    if (!indexFile) {
      response.writeHead(404).end();
      return;
    }
    await serveFile(indexFile, request, response);
    return;
  }
  if (!stat.isFile()) {
    response.writeHead(404).end();
    return;
  }
  await serveFile(canonicalCandidate, request, response);
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

async function serveFile(
  filePath: string,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  let body: Buffer;
  try {
    body = await fs.promises.readFile(filePath);
  } catch {
    response.writeHead(404).end();
    return;
  }
  respondBody(response, request, 200, contentTypeFor(filePath), body);
}

function respondBody(
  response: http.ServerResponse,
  request: http.IncomingMessage,
  status: number,
  contentType: string,
  body: string | Buffer,
): void {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": bytes.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

export const staticServerInternals = { contentTypeFor, decodeSegments, ROOT_STATUS_HTML };
