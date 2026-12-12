import path from "node:path";

export const APP_SCHEME = "app";
export const APP_HOST = "orbit";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/**
 * Resolves a custom-protocol request URL to a file inside the renderer build
 * directory. Anything outside the directory, non-file requests, and malformed
 * paths return `null` so the protocol handler can answer 404.
 */
export function resolveAppAssetPath(
  requestUrl: string,
  distDir: string,
): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.hostname !== APP_HOST) return null;

  const requestPath =
    url.pathname === "" || url.pathname === "/" ? "/index.html" : url.pathname;

  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;

  const relative = decoded.replace(/^\/+/, "");
  const segments = relative.split("/");
  if (segments.some((segment) => segment === "..")) return null;

  const root = path.resolve(distDir);
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function contentTypeForPath(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Production CSP: no inline scripts, no remote scripts, no framing. */
export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Dev-only CSP: permits the local Vite HTTP/WS origins and its inline preamble. */
export function developmentCsp(devOrigin: string): string {
  const wsOrigin = devOrigin.replace(/^http/, "ws");
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' ${devOrigin}`,
    `connect-src 'self' ${devOrigin} ${wsOrigin}`,
    `style-src 'self' 'unsafe-inline' ${devOrigin} https://fonts.googleapis.com`,
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: https:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
