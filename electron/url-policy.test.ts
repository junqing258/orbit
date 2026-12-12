import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  contentTypeForPath,
  developmentCsp,
  PRODUCTION_CSP,
  resolveAppAssetPath,
} from "./url-policy";

const DIST = path.resolve(__dirname, "..", "dist");

describe("resolveAppAssetPath", () => {
  it("maps the app root to index.html", () => {
    expect(resolveAppAssetPath("app://orbit/", DIST)).toBe(
      path.join(DIST, "index.html"),
    );
  });

  it("resolves assets inside the build directory", () => {
    expect(resolveAppAssetPath("app://orbit/assets/index-abc.js", DIST)).toBe(
      path.join(DIST, "assets", "index-abc.js"),
    );
  });

  it("decodes spaces and non-ASCII file names", () => {
    expect(
      resolveAppAssetPath("app://orbit/assets/%E4%B8%AD%E6%96%87%20name.png", DIST),
    ).toBe(path.join(DIST, "assets", "中文 name.png"));
  });

  it("rejects traversal, foreign hosts and malformed URLs", () => {
    // Standard-scheme URL parsing normalizes plain `..` segments; the result
    // must still stay inside the build directory.
    expect(resolveAppAssetPath("app://orbit/../secret", DIST)).toBe(
      path.join(DIST, "secret"),
    );
    expect(resolveAppAssetPath("app://orbit/%2e%2e/secret", DIST)).toBe(
      path.join(DIST, "secret"),
    );
    // Encoded separators only become traversal after decoding, so they are
    // rejected explicitly.
    expect(resolveAppAssetPath("app://orbit/assets/..%2f..%2fsecret", DIST)).toBeNull();
    expect(resolveAppAssetPath("app://orbit/a%5c..%5csecret", DIST)).toBeNull();
    expect(resolveAppAssetPath("app://evil/index.html", DIST)).toBeNull();
    expect(resolveAppAssetPath("https://orbit/index.html", DIST)).toBeNull();
    expect(resolveAppAssetPath("not a url", DIST)).toBeNull();
  });
});

describe("content and CSP policies", () => {
  it("maps known extensions and falls back to binary", () => {
    expect(contentTypeForPath("index.html")).toContain("text/html");
    expect(contentTypeForPath("app.js")).toContain("text/javascript");
    expect(contentTypeForPath("logo.svg")).toBe("image/svg+xml");
    expect(contentTypeForPath("archive.bin")).toBe("application/octet-stream");
  });

  it("keeps the production CSP free of inline and remote scripts", () => {
    const scriptDirective = PRODUCTION_CSP.split(";").find((directive) =>
      directive.trim().startsWith("script-src"),
    );
    expect(scriptDirective?.trim()).toBe("script-src 'self'");
    expect(PRODUCTION_CSP).not.toContain("http:");
    expect(PRODUCTION_CSP).toContain("frame-ancestors 'none'");
  });

  it("allows only the local Vite origins in development", () => {
    const csp = developmentCsp("http://127.0.0.1:1420");
    expect(csp).toContain("http://127.0.0.1:1420");
    expect(csp).toContain("ws://127.0.0.1:1420");
    expect(csp).not.toContain("example.com");
  });
});
