/**
 * Unified HTTP transport for the built-in kernel.
 *
 * Precedence for proxies: explicit config > environment (HTTP(S)_PROXY / ALL_PROXY) >
 * system proxy (when provided) > direct. NO_PROXY matching understands loopback,
 * IPv6 literals, suffix domains and wildcard "*". Authentication headers are not
 * forwarded across origins on redirect. Custom CA certificates are supported.
 */
import { spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

import type { TransportConfig } from "./types";

export type TransportErrorKind =
  | "refused"
  | "dns"
  | "timeout"
  | "tls"
  | "network"
  | "aborted"
  | "proxy";

export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly errno: string | null;
  readonly causeError: unknown;
  constructor(kind: TransportErrorKind, message: string, errno: string | null = null, cause?: unknown) {
    super(message);
    this.name = "TransportError";
    this.kind = kind;
    this.errno = errno;
    this.causeError = cause;
  }
}

export interface ResolvedTransport {
  proxy: URL | null;
  caCert: string | null;
  env: NodeJS.ProcessEnv;
}

export interface TransportRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
  transport?: TransportConfig;
  connectTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  totalTimeoutMs?: number;
  maxRedirects?: number;
  /** Injectable for tests. */
  env?: NodeJS.ProcessEnv;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: nodeStream;
  url: string;
  abort(): void;
}

type nodeStream = AsyncIterable<Buffer> & {
  destroy(error?: Error): void;
  on(event: "data" | "end" | "error" | "close", listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
};

function envValue(env: NodeJS.ProcessEnv, names: string[]): string | null {
  for (const name of names) {
    const value = env[name];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function normaliseHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 0) value = value.slice(1, end);
  }
  if (value.startsWith("::ffff:")) value = value.slice(7);
  return value;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function matchesNoProxyEntry(host: string, port: string, rawEntry: string): boolean {
  let entry = rawEntry.trim().toLowerCase();
  if (!entry) return false;
  if (entry === "*") return true;
  // entry may include a port ("host:port" or "[::1]:port")
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close > 0) {
      const entryHost = entry.slice(1, close);
      const rest = entry.slice(close + 1);
      if (rest.startsWith(":") && rest.slice(1) !== port) return false;
      entry = entryHost;
    }
  } else {
    const colon = entry.lastIndexOf(":");
    if (colon > 0 && entry.indexOf(":") === colon) {
      const entryPort = entry.slice(colon + 1);
      if (/^\d+$/u.test(entryPort)) {
        if (entryPort !== port) return false;
        entry = entry.slice(0, colon);
      }
    }
  }
  const h = normaliseHost(host);
  if (entry.includes("/")) {
    const [netPart, bitsRaw] = entry.split("/");
    const bits = Number(bitsRaw);
    const ip = ipv4ToInt(h);
    const base = ipv4ToInt(netPart);
    if (ip === null || base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  }
  const entryHost = normaliseHost(entry);
  if (!entryHost) return false;
  if (h === entryHost) return true;
  if (entryHost.startsWith(".")) return h.endsWith(entryHost);
  if (entryHost.startsWith("*.")) return h.endsWith(entryHost.slice(1));
  return h.endsWith(`.${entryHost}`);
}

export function noProxyMatches(
  target: URL,
  noProxy: string | string[] | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const entries: string[] = [];
  if (Array.isArray(noProxy)) entries.push(...noProxy);
  else if (typeof noProxy === "string") entries.push(...noProxy.split(","));
  const envNoProxy = envValue(env, ["NO_PROXY", "no_proxy"]);
  if (envNoProxy) entries.push(...envNoProxy.split(","));
  if (entries.length === 0) return false;
  const host = normaliseHost(target.hostname);
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return entries.some((entry) => matchesNoProxyEntry(host, port, entry));
}

interface SystemProxyInfo {
  httpProxy: string | null;
  httpsProxy: string | null;
  exceptions: string[];
}

let systemProxyCache: SystemProxyInfo | null | undefined;

/** Detects the macOS system proxy settings once per process (best effort). */
export function detectSystemProxy(): SystemProxyInfo {
  if (systemProxyCache !== undefined) {
    return (
      systemProxyCache ?? { httpProxy: null, httpsProxy: null, exceptions: [] }
    );
  }
  if (process.platform !== "darwin") {
    systemProxyCache = { httpProxy: null, httpsProxy: null, exceptions: [] };
    return systemProxyCache;
  }
  try {
    const result = spawnSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 1_500,
    });
    if (result.status !== 0 || !result.stdout) {
      systemProxyCache = { httpProxy: null, httpsProxy: null, exceptions: [] };
      return systemProxyCache;
    }
    const values = new Map<string, string>();
    const exceptions: string[] = [];
    let inExceptions = false;
    for (const rawLine of result.stdout.split("\n")) {
      const line = rawLine.trim();
      if (line.startsWith("ExceptionsList")) {
        inExceptions = true;
        continue;
      }
      if (inExceptions) {
        const entry = line.match(/^\d+\s*:\s*(.+)$/u);
        if (entry) exceptions.push(entry[1].trim());
        else if (line.includes(":") && !/^\d+\s*:/u.test(line)) inExceptions = false;
      }
      const match = line.match(/^([A-Za-z0-9]+)\s*:\s*(.+)$/u);
      if (match) values.set(match[1], match[2].trim());
    }
    const build = (enable: string, host: string, port: string): string | null => {
      if (values.get(enable) !== "1") return null;
      const h = values.get(host);
      const p = values.get(port);
      if (!h || !p) return null;
      return `http://${h}:${p}`;
    };
    systemProxyCache = {
      httpProxy: build("HTTPEnable", "HTTPProxy", "HTTPPort"),
      httpsProxy: build("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
      exceptions,
    };
  } catch {
    systemProxyCache = { httpProxy: null, httpsProxy: null, exceptions: [] };
  }
  return systemProxyCache;
}

export function resetSystemProxyCacheForTest(): void {
  systemProxyCache = undefined;
}

export function resolveProxy(
  target: URL,
  transport?: TransportConfig,
  env: NodeJS.ProcessEnv = process.env,
): URL | null {
  const noProxy = transport?.noProxy ?? null;
  if (noProxyMatches(target, noProxy, env)) return null;
  const explicit = transport?.proxy?.trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit.includes("://") ? explicit : `http://${explicit}`);
      return ["http:", "https:"].includes(parsed.protocol) ? parsed : null;
    } catch {
      return null;
    }
  }
  const envProxy =
    target.protocol === "https:"
      ? envValue(env, ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"])
      : envValue(env, ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]);
  const explicitSystem =
    transport && "systemProxy" in transport ? transport.systemProxy : undefined;
  let candidate: string | null = null;
  let candidateIsSystem = false;
  if (envProxy) {
    candidate = envProxy;
  } else if (explicitSystem !== null) {
    if (explicitSystem !== undefined) {
      candidate = explicitSystem.trim() || null;
    } else {
      const system = detectSystemProxy();
      const host = normaliseHost(target.hostname);
      const loopback =
        host === "localhost" ||
        host === "::1" ||
        host === "0.0.0.0" ||
        host.startsWith("127.");
      const bypassed = system.exceptions.some((entry) =>
        matchesNoProxyEntry(host, target.port || (target.protocol === "https:" ? "443" : "80"), entry),
      );
      if (!loopback && !bypassed) {
        candidate = target.protocol === "https:" ? system.httpsProxy : system.httpProxy;
        candidateIsSystem = candidate !== null;
      }
    }
  }
  void candidateIsSystem;
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate.includes("://") ? candidate : `http://${candidate}`);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function classifyNetworkError(error: unknown): TransportError {
  const err = error as NodeJS.ErrnoException & { code?: string };
  const code = typeof err?.code === "string" ? err.code : null;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ECONNREFUSED") {
    return new TransportError("refused", `connection refused (${message})`, code, error);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new TransportError("dns", `address could not be resolved (${message})`, code, error);
  }
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") {
    return new TransportError("timeout", `connection timed out (${message})`, code, error);
  }
  if (
    code === "CERT_HAS_EXPIRED" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    code?.startsWith("ERR_SSL") ||
    code?.startsWith("ERR_TLS")
  ) {
    return new TransportError("tls", `TLS error (${message})`, code, error);
  }
  return new TransportError("network", message, code, error);
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && (error.name === "AbortError" || error.message === "aborted")) ||
    (typeof error === "object" && error !== null && (error as { code?: string }).code === "ABORT_ERR")
  );
}

function lowerHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

function proxyAuthHeader(proxy: URL): Record<string, string> {
  if (!proxy.username) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { "Proxy-Authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

function performSingleRequest(
  target: URL,
  options: TransportRequestOptions,
  proxy: URL | null,
  caCert: string | null,
  signal: AbortSignal | undefined,
  redirectDepth: number,
  redirects: Array<{ status: number; location: string }>,
): Promise<TransportResponse> {
  return new Promise<TransportResponse>((resolve, reject) => {
    const method = options.method ?? "POST";
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "user-agent")) {
      headers["User-Agent"] = "orbit-kernel/0.1";
    }
    const bodyBuf =
      options.body === undefined
        ? null
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, "utf8");
    if (bodyBuf) headers["Content-Length"] = String(bodyBuf.length);
    else if (method !== "GET" && method !== "HEAD") headers["Content-Length"] = "0";

    const connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
    const firstByteTimeoutMs = options.firstByteTimeoutMs ?? 120_000;
    const totalTimeoutMs = options.totalTimeoutMs ?? 0;
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let firstByteTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let activeRequest: http.ClientRequest | null = null;
    let tunnelSocket: net.Socket | null = null;
    let responseBody: nodeStream | null = null;

    const cleanupTimers = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (firstByteTimer) clearTimeout(firstByteTimer);
      connectTimer = null;
      firstByteTimer = null;
    };
    const destroyEverything = () => {
      cleanupTimers();
      if (totalTimer) clearTimeout(totalTimer);
      totalTimer = null;
      try {
        responseBody?.destroy();
      } catch {
        // Ignore.
      }
      try {
        activeRequest?.destroy();
      } catch {
        // Ignore.
      }
      try {
        tunnelSocket?.destroy();
      } catch {
        // Ignore.
      }
    };
    const abort = () => {
      destroyEverything();
      if (!settled) {
        settled = true;
        reject(new TransportError("aborted", "request aborted"));
      }
    };
    const onAbort = () => abort();
    if (signal?.aborted) {
      reject(new TransportError("aborted", "request aborted"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const fail = (error: TransportError) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      destroyEverything();
      reject(error);
    };

    const finish = (response: TransportResponse) => {
      if (settled) {
        response.abort();
        return;
      }
      settled = true;
      cleanupTimers();
      responseBody = response.body;
      const onDone = () => {
        if (totalTimer) clearTimeout(totalTimer);
        totalTimer = null;
        signal?.removeEventListener("abort", onAbort);
        if (responseBody) {
          responseBody.removeListener("end", onDone);
          responseBody.removeListener("close", onDone);
          responseBody.removeListener("error", onDone);
        }
      };
      responseBody.on("end", onDone);
      responseBody.on("close", onDone);
      responseBody.on("error", onDone);
      resolve(response);
    };

    const handleResponse = (response: http.IncomingMessage) => {
      if (firstByteTimer) clearTimeout(firstByteTimer);
      firstByteTimer = null;
      const status = response.statusCode ?? 0;
      const responseHeaders = lowerHeaders(response.headers);
      const location = responseHeaders.location;
      const maxRedirects = options.maxRedirects ?? 5;
      if (
        [301, 302, 303, 307, 308].includes(status) &&
        location &&
        redirectDepth < maxRedirects
      ) {
        response.resume();
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          fail(new TransportError("network", `invalid redirect location: ${location}`));
          return;
        }
        if (!["http:", "https:"].includes(next.protocol)) {
          fail(new TransportError("network", `unsupported redirect protocol: ${next.protocol}`));
          return;
        }
        const nextHeaders = { ...(options.headers ?? {}) };
        if (next.origin !== target.origin) {
          for (const key of Object.keys(nextHeaders)) {
            const lower = key.toLowerCase();
            if (
              lower === "authorization" ||
              lower === "x-api-key" ||
              lower === "api-key" ||
              lower === "proxy-authorization"
            ) {
              delete nextHeaders[key];
            }
          }
        }
        const nextMethod =
          status === 303 && method !== "GET" && method !== "HEAD" ? "GET" : method;
        const nextBody =
          nextMethod === "GET" || nextMethod === "HEAD" ? undefined : options.body;
        signal?.removeEventListener("abort", onAbort);
        cleanupTimers();
        settled = true;
        performSingleRequest(
          next,
          { ...options, method: nextMethod, headers: nextHeaders, body: nextBody },
          resolveProxy(next, options.transport, options.env ?? process.env),
          caCert,
          signal,
          redirectDepth + 1,
          [...redirects, { status, location: location }],
        ).then(resolve, reject);
        return;
      }
      if (totalTimeoutMs > 0) {
        if (totalTimer) clearTimeout(totalTimer);
        totalTimer = setTimeout(() => {
          abort();
        }, totalTimeoutMs);
        totalTimer.unref?.();
      }
      finish({
        status,
        headers: responseHeaders,
        body: response as unknown as nodeStream,
        url: target.toString(),
        abort,
      });
    };

    const startTotalTimer = () => {
      if (totalTimeoutMs <= 0) return;
      totalTimer = setTimeout(() => {
        fail(new TransportError("timeout", "request total timeout"));
      }, totalTimeoutMs);
      totalTimer.unref?.();
    };

    const issue = (socket?: tls.TLSSocket) => {
      const isHttpsTarget = target.protocol === "https:";
      const useProxy = proxy !== null;
      const proxyHttps = proxy?.protocol === "https:";
      let requestOptions: http.RequestOptions;
      if (!useProxy) {
        requestOptions = {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttpsTarget ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers,
        };
      } else if (isHttpsTarget) {
        requestOptions = {
          protocol: "https:",
          hostname: target.hostname,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          method,
          headers,
          agent: false,
        } as http.RequestOptions;
      } else {
        requestOptions = {
          protocol: "http:",
          hostname: proxy!.hostname,
          port: proxy!.port || (proxyHttps ? 443 : 80),
          path: target.toString(),
          method,
          headers: { ...headers, Host: target.host, ...proxyAuthHeader(proxy!) },
        };
      }
      if (isHttpsTarget && caCert) {
        (requestOptions as https.RequestOptions).ca = caCert;
      }
      if (isHttpsTarget && !useProxy && !net.isIP(target.hostname)) {
        (requestOptions as https.RequestOptions).servername = target.hostname;
      }
      if (isHttpsTarget && useProxy) {
        const tlsSocket = socket;
        (requestOptions as Record<string, unknown>).createConnection = () => {
          if (!tlsSocket) throw new TransportError("proxy", "proxy tunnel missing socket");
          return tlsSocket;
        };
      }

      const mod = requestOptions.protocol === "https:" ? https : http;
      let request: http.ClientRequest;
      try {
        request = mod.request(requestOptions, handleResponse);
      } catch (error) {
        fail(classifyNetworkError(error));
        return;
      }
      activeRequest = request;

      request.on("error", (error) => {
        if (isAbortError(error) || signal?.aborted) {
          fail(new TransportError("aborted", "request aborted"));
          return;
        }
        const transportError = classifyNetworkError(error);
        if (useProxy && transportError.kind !== "refused") {
          fail(new TransportError("proxy", transportError.message, transportError.errno, error));
        } else {
          fail(transportError);
        }
      });

      request.on("socket", (socketArg) => {
        const socket = socketArg as net.Socket;
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = setTimeout(() => {
          fail(new TransportError("timeout", "connect timeout"));
        }, connectTimeoutMs);
        connectTimer.unref?.();
        const onConnected = () => {
          if (connectTimer) clearTimeout(connectTimer);
          connectTimer = null;
        };
        if (!socket.connecting) onConnected();
        else socket.once("connect", onConnected);
        if (isHttpsTarget && !useProxy) {
          socket.once("secureConnect", onConnected);
        }
      });

      if (bodyBuf) request.write(bodyBuf);
      request.end();
      firstByteTimer = setTimeout(() => {
        fail(new TransportError("timeout", "no response from service"));
      }, firstByteTimeoutMs);
      firstByteTimer.unref?.();
      startTotalTimer();
    };

    const openTunnel = () => {
      if (!proxy) {
        issue();
        return;
      }
      const targetPort = target.port || 443;
      const isHttpsTarget = target.protocol === "https:";
      if (!isHttpsTarget) {
        issue();
        return;
      }
      const proxyMod = proxy.protocol === "https:" ? https : http;
      const connectReq = proxyMod.request({
        hostname: proxy.hostname,
        port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT",
        path: `${target.hostname}:${targetPort}`,
        headers: {
          Host: `${target.hostname}:${targetPort}`,
          ...proxyAuthHeader(proxy),
        },
        ...(proxy.protocol === "https:" && caCert ? { ca: caCert } : {}),
      });
      activeRequest = connectReq;
      connectTimer = setTimeout(() => {
        fail(new TransportError("timeout", "proxy connect timeout"));
      }, connectTimeoutMs);
      connectTimer.unref?.();
      connectReq.on("connect", (response, socket) => {
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
        if (response.statusCode !== 200) {
          socket.destroy();
          fail(
            new TransportError(
              "proxy",
              `proxy CONNECT failed with HTTP ${response.statusCode ?? 0}`,
            ),
          );
          return;
        }
        tunnelSocket = socket;
        let secureSocket: tls.TLSSocket;
        try {
          secureSocket = tls.connect({
            socket,
            host: target.hostname,
            ...(net.isIP(target.hostname) ? {} : { servername: target.hostname }),
            ...(caCert ? { ca: caCert } : {}),
          });
        } catch (error) {
          fail(classifyNetworkError(error));
          return;
        }
        const onSecureError = (error: Error) => {
          fail(classifyNetworkError(error));
        };
        secureSocket.once("error", onSecureError);
        secureSocket.once("secureConnect", () => {
          secureSocket.removeListener("error", onSecureError);
          tunnelSocket = secureSocket;
          issue(secureSocket);
        });
      });
      connectReq.on("error", (error) => {
        fail(
          new TransportError(
            "proxy",
            `proxy connection failed: ${error instanceof Error ? error.message : String(error)}`,
            (error as NodeJS.ErrnoException).code ?? null,
            error,
          ),
        );
      });
      connectReq.end();
    };

    openTunnel();
  });
}

export async function transportRequest(options: TransportRequestOptions): Promise<TransportResponse> {
  const target = new URL(options.url);
  if (!["http:", "https:"].includes(target.protocol)) {
    throw new TransportError("network", `unsupported URL protocol: ${target.protocol}`);
  }
  const env = options.env ?? process.env;
  const proxy = resolveProxy(target, options.transport, env);
  const caCert = options.transport?.caCert ?? env.ORBIT_CA_CERT ?? null;
  return performSingleRequest(target, options, proxy, caCert, options.signal, 0, []);
}

/** Read an entire response body as text. */
export async function readResponseText(body: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export const transportInternals = {
  classifyNetworkError,
  matchesNoProxyEntry,
  envValue,
};
