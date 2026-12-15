import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readResponseText, transportRequest } from "../kernel/transport";
import type { TransportConfig } from "../kernel/types";
import { isFileSync, parseJson } from "../util";

export const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const DEFAULT_CODEX_CLIENT_VERSION = "0.100.0";

export interface CodexAuthBinding {
  authProvider?: string | null;
  accountId?: string | null;
}

export interface CodexOAuthState {
  accessToken: string | null;
  refreshToken: string | null;
  accountId: string | null;
  codexAuthPath: string | null;
  ccswitchOAuthPath: string | null;
  managedAccountId: string | null;
}

export type ResolvedCodexOfficialAuth =
  | {
      kind: "chatgpt_oauth";
      baseUrl: string;
      apiKey: string | null;
      headers: Record<string, string>;
      hasCredential: boolean;
      oauth: CodexOAuthState;
    }
  | {
      kind: "api_key";
      apiKey: string;
    };

export interface CodexOfficialAuthOptions {
  ccswitchDir?: string | null;
  /** Codex CLI home containing auth.json; null disables reading it. */
  codexHomeDir?: string | null;
  authBinding?: CodexAuthBinding | null;
}

export interface EnsureCodexOAuthOptions {
  forceRefresh?: boolean;
  transport?: TransportConfig;
  tokenUrl?: string;
}

interface CachedTokenEntry {
  accessToken: string;
  refreshToken: string | null;
  accountId: string | null;
  updatedAt: number;
}

const tokenCache = new Map<string, CachedTokenEntry>();
const inFlightRefreshes = new Map<
  string,
  Promise<{ apiKey: string; headers: Record<string, string> } | null>
>();

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function defaultCodexHomeDir(): string {
  const fromEnv = process.env.CODEX_HOME?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : path.join(os.homedir(), ".codex");
}

export function isOfficialOpenAiBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "api.openai.com" &&
      (parsed.port || "443") === "443" &&
      (pathname === "" || pathname === "/v1")
    );
  } catch {
    return false;
  }
}

export function isChatGptCodexBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return (
      parsed.protocol === "https:" &&
      (host === "chatgpt.com" || host === "chat.openai.com") &&
      (pathname === "/backend-api/codex" || pathname.startsWith("/backend-api/codex/"))
    );
  } catch {
    return false;
  }
}

export function readCodexClientVersion(codexHomeDir?: string | null): string {
  if (codexHomeDir === null) return DEFAULT_CODEX_CLIENT_VERSION;
  const dir = codexHomeDir ?? defaultCodexHomeDir();
  const versionPath = path.join(dir, "version.json");
  if (!isFileSync(versionPath)) return DEFAULT_CODEX_CLIENT_VERSION;
  try {
    const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(versionPath, "utf8"));
    const version = trimmedString(parsed?.latest_version ?? parsed?.version);
    return version ?? DEFAULT_CODEX_CLIENT_VERSION;
  } catch {
    return DEFAULT_CODEX_CLIENT_VERSION;
  }
}

export function extractJwtPayload(
  token: string | null | undefined,
): Record<string, unknown> | null {
  const trimmed = trimmedString(token);
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 3) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractChatgptAccountIdFromJwt(
  token: string | null | undefined,
): string | null {
  const payload = extractJwtPayload(token);
  if (!payload) return null;
  const authClaim = payload["https://api.openai.com/auth"];
  if (authClaim && typeof authClaim === "object" && !Array.isArray(authClaim)) {
    return trimmedString((authClaim as Record<string, unknown>).chatgpt_account_id);
  }
  return null;
}

/** Returns true when the token is usable (non-empty and not within `skewMs` of JWT `exp`). */
export function isJwtValid(
  token: string | null | undefined,
  skewMs = 60_000,
): boolean {
  const trimmed = trimmedString(token);
  if (!trimmed) return false;
  const payload = extractJwtPayload(trimmed);
  if (!payload || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return true;
  }
  return payload.exp * 1000 > Date.now() + skewMs;
}

export function headersForCodexAccount(accountId: string | null): Record<string, string> {
  return accountId ? { "ChatGPT-Account-Id": accountId } : {};
}

interface ParsedCodexAuthFile {
  authMode: string | null;
  openAiApiKey: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  accountId: string | null;
}

function readCodexAuthFile(authPath: string | null): ParsedCodexAuthFile | null {
  if (!authPath || !isFileSync(authPath)) return null;
  try {
    const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(authPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const tokens =
      parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
        ? (parsed.tokens as Record<string, unknown>)
        : null;
    const accessToken = trimmedString(tokens?.access_token);
    const refreshToken = trimmedString(tokens?.refresh_token);
    const accountId =
      trimmedString(tokens?.account_id) ?? extractChatgptAccountIdFromJwt(accessToken);
    return {
      authMode: trimmedString(parsed.auth_mode)?.toLowerCase() ?? null,
      openAiApiKey: trimmedString(parsed.OPENAI_API_KEY),
      accessToken,
      refreshToken,
      accountId,
    };
  } catch {
    return null;
  }
}

interface ManagedAccountRecord {
  managedAccountId: string;
  chatgptAccountId: string | null;
  refreshToken: string | null;
  accessToken: string | null;
}

function readCcswitchManagedAccount(
  oauthPath: string | null,
  requestedAccountId: string | null,
  fallbackToDefault: boolean,
): ManagedAccountRecord | null {
  if (!oauthPath || !isFileSync(oauthPath)) return null;
  try {
    const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(oauthPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const accounts =
      parsed.accounts &&
      typeof parsed.accounts === "object" &&
      !Array.isArray(parsed.accounts)
        ? (parsed.accounts as Record<string, unknown>)
        : null;
    if (!accounts) return null;
    const targetId =
      trimmedString(requestedAccountId) ??
      (fallbackToDefault ? trimmedString(parsed.default_account_id) : null);
    if (!targetId) return null;
    const entry = accounts[targetId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    return {
      managedAccountId: targetId,
      chatgptAccountId: trimmedString(record.chatgpt_account_id),
      refreshToken: trimmedString(record.refresh_token),
      accessToken: trimmedString(record.access_token),
    };
  } catch {
    return null;
  }
}

function readCcswitchLiveAccountMeta(
  ccswitchDir: string | null,
): { accountId: string | null; chatgptAccountId: string | null } | null {
  if (!ccswitchDir) return null;
  const livePath = path.join(ccswitchDir, "codex_managed_oauth_live_auth.json");
  if (!isFileSync(livePath)) return null;
  try {
    const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(livePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return {
      accountId: trimmedString(parsed.account_id),
      chatgptAccountId: trimmedString(parsed.chatgpt_account_id),
    };
  } catch {
    return null;
  }
}

function cacheKeyFor(oauth: {
  managedAccountId?: string | null;
  accountId?: string | null;
  refreshToken?: string | null;
}): string | null {
  if (oauth.managedAccountId) return `managed:${oauth.managedAccountId}`;
  if (oauth.accountId) return `chatgpt:${oauth.accountId}`;
  if (oauth.refreshToken) return `rt:${oauth.refreshToken.slice(0, 24)}`;
  return null;
}

/**
 * Resolves credentials and endpoint for an official OpenAI / Codex provider when
 * `settings_config` does not supply an explicit API key.
 */
export function resolveCodexOfficialAuth(
  options: CodexOfficialAuthOptions,
): ResolvedCodexOfficialAuth | null {
  const authProvider = trimmedString(options.authBinding?.authProvider)?.toLowerCase() ?? null;
  const isCodexOAuthBinding = authProvider === "codex_oauth";
  const boundAccountId = trimmedString(options.authBinding?.accountId);

  const ccswitchDir = trimmedString(options.ccswitchDir);
  const ccswitchOAuthPath = ccswitchDir
    ? path.join(ccswitchDir, "codex_oauth_auth.json")
    : null;
  const managed = readCcswitchManagedAccount(
    ccswitchOAuthPath,
    boundAccountId,
    isCodexOAuthBinding,
  );
  const liveMeta = readCcswitchLiveAccountMeta(ccswitchDir);

  const codexAuthPath =
    options.codexHomeDir === null
      ? null
      : path.join(options.codexHomeDir ?? defaultCodexHomeDir(), "auth.json");
  const liveAuth = readCodexAuthFile(codexAuthPath);

  const liveHasChatgpt = Boolean(
    liveAuth &&
      (liveAuth.accessToken || liveAuth.refreshToken || liveAuth.authMode === "chatgpt"),
  );

  const liveMatchesBinding = (() => {
    if (!liveAuth || !liveHasChatgpt) return false;
    if (!boundAccountId) return true;
    if (managed?.chatgptAccountId && liveAuth.accountId) {
      return managed.chatgptAccountId === liveAuth.accountId;
    }
    if (liveMeta?.accountId) {
      return liveMeta.accountId === boundAccountId;
    }
    // No managed metadata available to distinguish accounts: accept live auth.json.
    return !managed;
  })();

  if (liveAuth && liveHasChatgpt && liveMatchesBinding) {
    const accountId = liveAuth.accountId ?? managed?.chatgptAccountId ?? null;
    const key = cacheKeyFor({
      managedAccountId: boundAccountId ?? managed?.managedAccountId ?? null,
      accountId,
      refreshToken: liveAuth.refreshToken ?? managed?.refreshToken ?? null,
    });
    const cached = key ? tokenCache.get(key) : null;
    const useCached = Boolean(
      cached &&
        isJwtValid(cached.accessToken) &&
        (!liveAuth.accessToken || !isJwtValid(liveAuth.accessToken)),
    );
    const accessToken = useCached ? cached!.accessToken : liveAuth.accessToken;
    const refreshToken =
      (useCached ? cached!.refreshToken : null) ??
      liveAuth.refreshToken ??
      managed?.refreshToken ??
      null;
    const oauth: CodexOAuthState = {
      accessToken,
      refreshToken,
      accountId,
      codexAuthPath,
      ccswitchOAuthPath: ccswitchOAuthPath && isFileSync(ccswitchOAuthPath) ? ccswitchOAuthPath : null,
      managedAccountId: boundAccountId ?? managed?.managedAccountId ?? null,
    };
    return {
      kind: "chatgpt_oauth",
      baseUrl: CHATGPT_CODEX_BASE_URL,
      apiKey: accessToken,
      headers: headersForCodexAccount(accountId),
      hasCredential: Boolean(accessToken || refreshToken),
      oauth,
    };
  }

  if (liveAuth && !isCodexOAuthBinding && liveAuth.openAiApiKey) {
    return { kind: "api_key", apiKey: liveAuth.openAiApiKey };
  }

  if (managed && (managed.accessToken || managed.refreshToken)) {
    const key = cacheKeyFor({
      managedAccountId: managed.managedAccountId,
      accountId: managed.chatgptAccountId,
      refreshToken: managed.refreshToken,
    });
    const cached = key ? tokenCache.get(key) : null;
    const accessToken =
      (cached && isJwtValid(cached.accessToken) ? cached.accessToken : null) ??
      managed.accessToken;
    const refreshToken = cached?.refreshToken ?? managed.refreshToken;
    const accountId = cached?.accountId ?? managed.chatgptAccountId;
    const oauth: CodexOAuthState = {
      accessToken,
      refreshToken,
      accountId,
      codexAuthPath,
      ccswitchOAuthPath: ccswitchOAuthPath && isFileSync(ccswitchOAuthPath) ? ccswitchOAuthPath : null,
      managedAccountId: managed.managedAccountId,
    };
    return {
      kind: "chatgpt_oauth",
      baseUrl: CHATGPT_CODEX_BASE_URL,
      apiKey: accessToken,
      headers: headersForCodexAccount(accountId),
      hasCredential: Boolean(accessToken || refreshToken),
      oauth,
    };
  }

  if (isCodexOAuthBinding) {
    const accountId = managed?.chatgptAccountId ?? null;
    return {
      kind: "chatgpt_oauth",
      baseUrl: CHATGPT_CODEX_BASE_URL,
      apiKey: null,
      headers: headersForCodexAccount(accountId),
      hasCredential: false,
      oauth: {
        accessToken: null,
        refreshToken: null,
        accountId,
        codexAuthPath,
        ccswitchOAuthPath:
          ccswitchOAuthPath && isFileSync(ccswitchOAuthPath) ? ccswitchOAuthPath : null,
        managedAccountId: boundAccountId ?? managed?.managedAccountId ?? null,
      },
    };
  }

  return null;
}

function persistRefreshedCodexAuth(
  codexAuthPath: string,
  previousRefreshToken: string,
  expectedAccountId: string | null,
  next: { accessToken: string; refreshToken: string | null; idToken: string | null },
): void {
  if (!isFileSync(codexAuthPath)) return;
  try {
    const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(codexAuthPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const tokens =
      parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
        ? ({ ...(parsed.tokens as Record<string, unknown>) } as Record<string, unknown>)
        : null;
    if (!tokens) return;
    const diskAccountId = trimmedString(tokens.account_id);
    if (expectedAccountId && diskAccountId && diskAccountId !== expectedAccountId) {
      return;
    }
    const diskRefresh = trimmedString(tokens.refresh_token);
    if (diskRefresh && diskRefresh !== previousRefreshToken) {
      return;
    }
    tokens.access_token = next.accessToken;
    if (next.refreshToken) tokens.refresh_token = next.refreshToken;
    if (next.idToken) tokens.id_token = next.idToken;
    const updated = {
      ...parsed,
      tokens,
      last_refresh: new Date().toISOString(),
    };
    const tmpPath = `${codexAuthPath}.orbit.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, codexAuthPath);
  } catch {
    // Best-effort persistence; never fail an active turn on auth.json write issues.
  }
}

/**
 * Ensures a valid ChatGPT OAuth access token is available for the given OAuth state.
 * Prefers valid in-memory/on-disk tokens first and only calls the OpenAI OAuth refresh
 * endpoint when missing, expired, or explicitly forced after HTTP 401.
 */
export async function ensureFreshCodexOAuth(
  oauth: CodexOAuthState,
  options: EnsureCodexOAuthOptions = {},
): Promise<{ apiKey: string; headers: Record<string, string> } | null> {
  const forceRefresh = options.forceRefresh === true;
  const key = cacheKeyFor(oauth);

  if (!forceRefresh && oauth.accessToken && isJwtValid(oauth.accessToken)) {
    return {
      apiKey: oauth.accessToken,
      headers: headersForCodexAccount(oauth.accountId),
    };
  }

  // Check shared in-memory cache (another concurrent session may have already refreshed).
  if (key) {
    const cached = tokenCache.get(key);
    if (
      cached &&
      isJwtValid(cached.accessToken) &&
      (!forceRefresh || cached.accessToken !== oauth.accessToken)
    ) {
      oauth.accessToken = cached.accessToken;
      if (cached.refreshToken) oauth.refreshToken = cached.refreshToken;
      if (cached.accountId) oauth.accountId = cached.accountId;
      return {
        apiKey: cached.accessToken,
        headers: headersForCodexAccount(oauth.accountId),
      };
    }
  }

  // Re-read ~/.codex/auth.json in case Codex CLI or CC Switch refreshed tokens on disk.
  if (oauth.codexAuthPath) {
    const disk = readCodexAuthFile(oauth.codexAuthPath);
    const matches =
      disk &&
      disk.accessToken &&
      (!oauth.accountId || !disk.accountId || disk.accountId === oauth.accountId);
    if (
      matches &&
      isJwtValid(disk.accessToken) &&
      (!forceRefresh || disk.accessToken !== oauth.accessToken)
    ) {
      oauth.accessToken = disk.accessToken;
      if (disk.refreshToken) oauth.refreshToken = disk.refreshToken;
      if (disk.accountId) oauth.accountId = disk.accountId;
      if (key) {
        tokenCache.set(key, {
          accessToken: disk.accessToken!,
          refreshToken: oauth.refreshToken,
          accountId: oauth.accountId,
          updatedAt: Date.now(),
        });
      }
      return {
        apiKey: disk.accessToken!,
        headers: headersForCodexAccount(oauth.accountId),
      };
    }
  }

  // Re-read freshest refresh_token from CC Switch if available.
  let refreshToken = oauth.refreshToken;
  if (oauth.ccswitchOAuthPath && oauth.managedAccountId) {
    const managed = readCcswitchManagedAccount(
      oauth.ccswitchOAuthPath,
      oauth.managedAccountId,
      false,
    );
    if (managed?.refreshToken) refreshToken = managed.refreshToken;
    if (managed?.chatgptAccountId && !oauth.accountId) {
      oauth.accountId = managed.chatgptAccountId;
    }
  }
  if (!refreshToken) return null;

  const dedupeKey = key ?? `rt:${refreshToken.slice(0, 24)}`;
  const existing = inFlightRefreshes.get(dedupeKey);
  if (existing) {
    const result = await existing;
    if (result) {
      oauth.accessToken = result.apiKey;
      const acct = result.headers["ChatGPT-Account-Id"] ?? oauth.accountId;
      oauth.accountId = acct;
    }
    return result;
  }

  const work = (async (): Promise<{
    apiKey: string;
    headers: Record<string, string>;
  } | null> => {
    const tokenUrl = options.tokenUrl ?? OPENAI_OAUTH_TOKEN_URL;
    const response = await transportRequest({
      url: tokenUrl,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: CODEX_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        scope: "openid profile email",
      }),
      transport: options.transport,
      connectTimeoutMs: 15_000,
      firstByteTimeoutMs: 15_000,
      totalTimeoutMs: 20_000,
      maxRedirects: 0,
    });
    const text = await readResponseText(response.body);
    if (response.status < 200 || response.status >= 300) {
      return null;
    }
    const parsed = parseJson<Record<string, unknown>>(text);
    const nextAccessToken = trimmedString(parsed?.access_token);
    if (!nextAccessToken) return null;
    const nextRefreshToken = trimmedString(parsed?.refresh_token) ?? refreshToken;
    const nextIdToken = trimmedString(parsed?.id_token);
    const nextAccountId =
      oauth.accountId ?? extractChatgptAccountIdFromJwt(nextAccessToken);

    oauth.accessToken = nextAccessToken;
    oauth.refreshToken = nextRefreshToken;
    oauth.accountId = nextAccountId;

    tokenCache.set(dedupeKey, {
      accessToken: nextAccessToken,
      refreshToken: nextRefreshToken,
      accountId: nextAccountId,
      updatedAt: Date.now(),
    });

    if (oauth.codexAuthPath) {
      persistRefreshedCodexAuth(oauth.codexAuthPath, refreshToken, nextAccountId, {
        accessToken: nextAccessToken,
        refreshToken: nextRefreshToken,
        idToken: nextIdToken,
      });
    }

    return {
      apiKey: nextAccessToken,
      headers: headersForCodexAccount(nextAccountId),
    };
  })();

  inFlightRefreshes.set(dedupeKey, work);
  try {
    return await work;
  } finally {
    inFlightRefreshes.delete(dedupeKey);
  }
}

export function clearCodexOAuthCacheForTest(): void {
  tokenCache.clear();
  inFlightRefreshes.clear();
}
