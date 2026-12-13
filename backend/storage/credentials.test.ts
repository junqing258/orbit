import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CredentialStore, credentialHelperPath } from "./credentials";
import { acquireDataDirLock } from "./lock";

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

describe("CredentialStore", () => {
  it("shares its cache across clones and tracks updates and deletion", () => {
    const target = path.join(tempDir("orbit-cred-cache-"), "credentials.json");
    const store = new CredentialStore({ fallbackOnly: true, fallbackPath: target });
    store.setSecret("key", "first");
    expect(store.getSecret("key")).toBe("first");
    fs.unlinkSync(target);
    expect(store.getSecret("key")).toBe("first");
    store.setSecret("key", "updated");
    expect(store.getSecret("key")).toBe("updated");
    store.deleteSecret("key");
    expect(store.getSecret("key")).toBeNull();
    // Cached absence avoids repeated storage access even after invalid JSON.
    fs.writeFileSync(target, "invalid json");
    expect(store.getSecret("key")).toBeNull();
  });

  it("persists fallback credentials with 0600 permissions", () => {
    const target = path.join(tempDir("orbit-cred-file-"), "credentials.json");
    const store = new CredentialStore({ fallbackOnly: true, fallbackPath: target });
    const key = CredentialStore.makeBotRef("test-ch");
    store.setSecret(key, "secret-token-1");
    expect(store.getSecret(key)).toBe("secret-token-1");
    const mode = fs.statSync(target).mode & 0o777;
    expect(mode).toBe(0o600);
    store.deleteSecret(key);
    expect(store.getSecret(key)).toBeNull();
  });

  it("reports whether the macOS credential helper is available", () => {
    const helper = credentialHelperPath();
    if (process.platform === "darwin") {
      expect(helper === null || fs.existsSync(helper)).toBe(true);
    } else {
      expect(helper).toBeNull();
    }
  });
});

describe("data directory lock", () => {
  it("excludes a second holder and releases on demand", async () => {
    const directory = tempDir("orbit-lock-");
    const first = await acquireDataDirLock(directory);
    await expect(acquireDataDirLock(directory)).rejects.toThrow("已被另一个");
    first.release();
    const second = await acquireDataDirLock(directory);
    second.release();
  });
});
