import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { defaultOrbitDataDir, errorMessage, pathExistsSync, parseJson } from "../util";

export const CREDENTIAL_SERVICE = "com.orbit.desktop";

interface HelperResult {
  ok?: boolean;
  secret?: string | null;
  error?: string;
}

function helperCandidatePaths(): string[] {
  const candidates: string[] = [];
  if (process.env.ORBIT_CREDENTIAL_HELPER) {
    candidates.push(process.env.ORBIT_CREDENTIAL_HELPER);
  }
  const dir = process.env.ORBIT_NATIVE_HELPER_DIR;
  if (dir) candidates.push(path.join(dir, "orbit-credentials"));
  candidates.push(
    path.resolve(__dirname, "..", "..", "native", "macos", "bin", "orbit-credentials"),
  );
  candidates.push(
    path.resolve(__dirname, "..", "native", "macos", "bin", "orbit-credentials"),
  );
  return candidates;
}

let cachedHelper: string | null | undefined;

export function credentialHelperPath(): string | null {
  if (cachedHelper !== undefined) return cachedHelper;
  if (process.platform !== "darwin") {
    cachedHelper = null;
    return null;
  }
  cachedHelper =
    helperCandidatePaths().find((candidate) => pathExistsSync(candidate)) ?? null;
  return cachedHelper;
}

function runHelperSync(request: unknown, timeoutMs = 10_000): HelperResult {
  const helper = credentialHelperPath();
  if (!helper) throw new Error("credential helper unavailable");
  const outcome = spawnSync(helper, [], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: timeoutMs,
    env: process.env,
  });
  if (outcome.error) throw outcome.error;
  if (outcome.status !== 0) {
    throw new Error(
      (outcome.stderr ?? "").trim() || `credential helper exited ${outcome.status}`,
    );
  }
  const line = (outcome.stdout ?? "")
    .split("\n")
    .find((entry) => entry.trim().length > 0);
  const parsed = line ? parseJson<HelperResult>(line) : undefined;
  if (!parsed || parsed.ok === false) {
    throw new Error(parsed?.error ?? "credential helper returned invalid JSON");
  }
  return parsed;
}

function runHelper(request: unknown, timeoutMs = 10_000): Promise<HelperResult> {
  const helper = credentialHelperPath();
  if (!helper) {
    return Promise.reject(new Error("credential helper unavailable"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("credential helper timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `credential helper exited ${code}`));
        return;
      }
      const line = stdout.split("\n").find((entry) => entry.trim().length > 0);
      const parsed = line ? parseJson<HelperResult>(line) : undefined;
      if (!parsed || parsed.ok === false) {
        reject(new Error(parsed?.error ?? "credential helper returned invalid JSON"));
        return;
      }
      resolve(parsed);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/**
 * Wraps macOS Keychain with the same service/account layout the previous
 * client used, plus a 0600 fallback file for unsigned development instances.
 * Reads and writes are synchronous on purpose: storage APIs call them inside
 * SQLite-backed command handlers, and secrets never enter argv or logs.
 */
export class CredentialStore {
  private readonly cache = new Map<string, string | null>();
  private readonly fallbackOnly: boolean;
  private readonly fallbackPath: string;

  constructor(options?: { fallbackOnly?: boolean; fallbackPath?: string; useKeychain?: boolean }) {
    this.fallbackOnly = options?.fallbackOnly ?? false;
    this.fallbackPath =
      options?.fallbackPath ?? path.join(defaultOrbitDataDir(), ".credentials.json");
  }

  static makeRef(providerId: string): string {
    return `orbit:provider:${providerId}`;
  }

  static makeBotRef(channelId: string): string {
    return `orbit:bot:${channelId}:token`;
  }

  static makeWebSearchRef(provider = "tavily"): string {
    return `orbit:websearch:${provider}`;
  }

  private keychainAvailable(): boolean {
    return !this.fallbackOnly && credentialHelperPath() !== null;
  }

  setSecret(credentialRef: string, secret: string): void {
    this.cache.delete(credentialRef);
    this.setSecretUncached(credentialRef, secret);
    this.cache.set(credentialRef, secret);
  }

  private setSecretUncached(credentialRef: string, secret: string): void {
    if (this.keychainAvailable()) {
      try {
        runHelperSync({ op: "set", ref: credentialRef, value: secret });
        // Remove any stale fallback copy when Keychain succeeds.
        this.deleteFallbackSecret(credentialRef);
        return;
      } catch (error) {
        if (process.env.ORBIT_DEBUG_CREDENTIALS === "1") {
          console.error(`keychain write failed: ${errorMessage(error)}`);
        }
      }
    }
    this.setFallbackSecret(credentialRef, secret);
  }

  getSecret(credentialRef: string): string | null {
    if (this.cache.has(credentialRef)) {
      return this.cache.get(credentialRef) ?? null;
    }
    const secret = this.getSecretUncached(credentialRef);
    // Cache absence too, including denied Keychain reads without a fallback.
    this.cache.set(credentialRef, secret);
    return secret;
  }

  private getSecretUncached(credentialRef: string): string | null {
    if (this.keychainAvailable()) {
      try {
        const result = runHelperSync({ op: "get", ref: credentialRef });
        if (typeof result.secret === "string" && result.secret.length > 0) {
          return result.secret;
        }
      } catch (error) {
        if (process.env.ORBIT_DEBUG_CREDENTIALS === "1") {
          console.error(`keychain read failed: ${errorMessage(error)}`);
        }
      }
    }
    return this.getFallbackSecret(credentialRef);
  }

  deleteSecret(credentialRef: string): void {
    this.cache.delete(credentialRef);
    if (this.keychainAvailable()) {
      try {
        runHelperSync({ op: "delete", ref: credentialRef });
      } catch {
        // Deleting a missing Keychain item is already the desired end state.
      }
    }
    this.deleteFallbackSecret(credentialRef);
    this.cache.set(credentialRef, null);
  }

  private loadFallbackMap(): Map<string, string> {
    if (!fs.existsSync(this.fallbackPath)) return new Map();
    const raw = fs.readFileSync(this.fallbackPath, "utf8");
    if (raw.trim().length === 0) return new Map();
    const parsed = parseJson<Record<string, unknown>>(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("failed to parse fallback credentials");
    }
    const map = new Map<string, string>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") map.set(key, value);
    }
    return map;
  }

  private saveFallbackMap(map: Map<string, string>): void {
    fs.mkdirSync(path.dirname(this.fallbackPath), { recursive: true });
    fs.writeFileSync(
      this.fallbackPath,
      `${JSON.stringify(Object.fromEntries(map), null, 2)}\n`,
      { mode: 0o600 },
    );
    try {
      fs.chmodSync(this.fallbackPath, 0o600);
    } catch {
      // Best effort on non-Unix file systems.
    }
  }

  private setFallbackSecret(credentialRef: string, secret: string): void {
    const map = this.loadFallbackMap();
    map.set(credentialRef, secret);
    this.saveFallbackMap(map);
  }

  private getFallbackSecret(credentialRef: string): string | null {
    return this.loadFallbackMap().get(credentialRef) ?? null;
  }

  private deleteFallbackSecret(credentialRef: string): void {
    const map = this.loadFallbackMap();
    if (map.delete(credentialRef)) {
      this.saveFallbackMap(map);
    }
  }
}

export const credentialStoreInternals = {
  runHelper,
  helperCandidatePaths,
};
