import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  CcSwitchProviderRecord,
  CcSwitchStatus,
  Provider,
  ProviderFormat,
  ProviderModel,
} from "../types";
import {
  defaultCodexHomeDir,
  isOfficialOpenAiBaseUrl,
  resolveCodexOfficialAuth,
  type CodexAuthBinding,
  type CodexOAuthState,
} from "./codex-oauth";
import { isFileSync, now, parseJson } from "../util";

export type { CcSwitchProviderRecord, CcSwitchStatus } from "../types";
import { parse as parseToml } from "smol-toml";

export interface CcSwitchLoadResult {
  status: CcSwitchStatus;
  records: CcSwitchProviderRecord[];
}

export interface CcSwitchLoadOptions {
  /** Codex CLI home containing models_cache.json; null disables reading it. */
  codexHomeDir?: string | null;
}

export function defaultCcswitchDir(): string | null {
  return path.join(os.homedir(), ".cc-switch");
}

export function computeConfigVersion(
  baseUrl: string,
  model: string | null | undefined,
  apiKey: string | null | undefined,
): string {
  return computeConfigVersionWithModels(baseUrl, model, apiKey, []);
}

export function computeConfigVersionWithModels(
  baseUrl: string,
  model: string | null | undefined,
  apiKey: string | null | undefined,
  models: ProviderModel[],
  extraSignature = "",
): string {
  const hasher = crypto.createHash("sha256");
  hasher.update(baseUrl);
  hasher.update("|");
  hasher.update(model ?? "");
  hasher.update("|");
  hasher.update(apiKey ?? "");
  for (const item of models) {
    if (item.contextWindow !== null && item.contextWindow !== undefined) {
      hasher.update("|m:");
      hasher.update(item.id);
      hasher.update(":");
      hasher.update(String(item.contextWindow ?? 0));
      hasher.update(":");
      hasher.update(String(item.autoCompactTokenLimit ?? 0));
    } else if (item.autoCompactTokenLimit !== null && item.autoCompactTokenLimit !== undefined) {
      hasher.update("|m:");
      hasher.update(item.id);
      hasher.update(":");
      hasher.update("0");
      hasher.update(":");
      hasher.update(String(item.autoCompactTokenLimit ?? 0));
    }
  }
  if (extraSignature) {
    hasher.update("|x:");
    hasher.update(extraSignature);
  }
  return hasher.digest("hex").slice(0, 12);
}

export function detectCcswitchStatus(): CcSwitchStatus {
  return loadCcswitchCodexProviders().status;
}

export function loadCcswitchCodexProviders(
  options: CcSwitchLoadOptions = {},
): CcSwitchLoadResult {
  const dir = defaultCcswitchDir();
  if (!dir) {
    return {
      status: {
        installed: false,
        configDir: null,
        sourceFormat: null,
        providerCount: 0,
        lastError: null,
      },
      records: [],
    };
  }
  return loadCcswitchFromDir(dir, options);
}

function emptyStatus(dir?: string, error?: string): CcSwitchStatus {
  return {
    installed: false,
    configDir: dir ?? null,
    sourceFormat: null,
    providerCount: 0,
    lastError: error ?? null,
  };
}

export function loadCcswitchFromDir(
  dir: string,
  options: CcSwitchLoadOptions = {},
): CcSwitchLoadResult {
  if (!fs.existsSync(dir)) {
    return { status: emptyStatus(dir), records: [] };
  }
  const dbPath = path.join(dir, "cc-switch.db");
  if (isFileSync(dbPath)) {
    try {
      const records = readFromSqlite(dbPath, options);
      return {
        status: {
          installed: true,
          configDir: dir,
          sourceFormat: "sqlite",
          providerCount: records.length,
          lastError: null,
        },
        records,
      };
    } catch (error) {
      return {
        status: {
          installed: true,
          configDir: dir,
          sourceFormat: "sqlite",
          providerCount: 0,
          lastError: String(error),
        },
        records: [],
      };
    }
  }
  const jsonPath = path.join(dir, "config.json");
  if (isFileSync(jsonPath)) {
    try {
      const records = readFromJson(jsonPath, options);
      return {
        status: {
          installed: true,
          configDir: dir,
          sourceFormat: "json",
          providerCount: records.length,
          lastError: null,
        },
        records,
      };
    } catch (error) {
      return {
        status: {
          installed: true,
          configDir: dir,
          sourceFormat: "json",
          providerCount: 0,
          lastError: String(error),
        },
        records: [],
      };
    }
  }
  return {
    status: {
      installed: true,
      configDir: dir,
      sourceFormat: null,
      providerCount: 0,
      lastError:
        "CC Switch directory exists, but no cc-switch.db or config.json found",
    },
    records: [],
  };
}

function normalizeOptionalStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set(rows.map((row) => String(row.name).toLowerCase()));
  } catch {
    return new Set();
  }
}

function codexModelsCachePath(options: CcSwitchLoadOptions): string | null {
  if (options.codexHomeDir === null) return null;
  const dir = options.codexHomeDir ?? defaultCodexHomeDir();
  return dir ? path.join(dir, "models_cache.json") : null;
}

function readCodexCliModels(cachePath: string | null): ProviderModel[] {
  if (!cachePath || !isFileSync(cachePath)) return [];
  const parsed = parseJson<Record<string, unknown>>(fs.readFileSync(cachePath, "utf8"));
  const entries = Array.isArray(parsed?.models) ? parsed.models : [];
  const ranked: Array<{ priority: number; order: number; model: ProviderModel }> = [];
  entries.forEach((entry, order) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const record = entry as Record<string, unknown>;
    const slug = typeof record.slug === "string" ? record.slug.trim() : "";
    if (!slug) return;
    if (record.visibility === "hide" || record.supported_in_api === false) return;
    const displayName =
      typeof record.display_name === "string" && record.display_name.trim().length > 0
        ? record.display_name.trim()
        : null;
    const reasoningLevels = Array.isArray(record.supported_reasoning_levels)
      ? record.supported_reasoning_levels
          .map((item) => {
            if (typeof item === "string") return item.trim().toLowerCase();
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const effort = (item as Record<string, unknown>).effort;
              return typeof effort === "string" ? effort.trim().toLowerCase() : "";
            }
            return "";
          })
          .filter((item) => item.length > 0)
      : [];
    const contextValue = record.context_window ?? record.max_context_window;
    const contextWindow =
      typeof contextValue === "number" && contextValue > 0 ? contextValue : null;
    const priority =
      typeof record.priority === "number" && Number.isFinite(record.priority)
        ? record.priority
        : Number.MAX_SAFE_INTEGER;
    ranked.push({
      priority,
      order,
      model: {
        id: slug,
        displayName,
        reasoningLevels,
        contextWindow,
        autoCompactTokenLimit: null,
        source: "builtin",
      },
    });
  });
  ranked.sort((left, right) => left.priority - right.priority || left.order - right.order);
  const models: ProviderModel[] = [];
  for (const item of ranked) pushUniqueModel(models, item.model);
  return models;
}

interface OfficialCodexMeta {
  official: boolean;
  authBinding: CodexAuthBinding | null;
}

function parseOfficialCodexMeta(id: string, metaRaw: unknown): OfficialCodexMeta {
  const lower = id.toLowerCase();
  let official = lower === "codex-official" || lower.startsWith("codex-official-");
  let authBinding: CodexAuthBinding | null = null;
  let meta: Record<string, unknown> | null = null;
  if (typeof metaRaw === "string" && metaRaw.trim().length > 0) {
    const parsed = parseJson<Record<string, unknown>>(metaRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      meta = parsed;
    }
  } else if (metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)) {
    meta = metaRaw as Record<string, unknown>;
  }
  if (meta) {
    if (meta.category === "official") official = true;
    const binding = meta.authBinding;
    if (binding && typeof binding === "object" && !Array.isArray(binding)) {
      const record = binding as Record<string, unknown>;
      const authProvider =
        typeof record.authProvider === "string" && record.authProvider.trim().length > 0
          ? record.authProvider.trim()
          : null;
      const accountId =
        typeof record.accountId === "string" && record.accountId.trim().length > 0
          ? record.accountId.trim()
          : null;
      if (authProvider || accountId) {
        authBinding = { authProvider, accountId };
      }
      if (authProvider?.toLowerCase() === "codex_oauth") {
        official = true;
      }
    }
  }
  return { official, authBinding };
}

function resolveOfficialProviderAuth(options: {
  official: boolean;
  authBinding: CodexAuthBinding | null;
  fields: ExtractedProviderFields;
  ccswitchDir: string;
  codexHomeDir?: string | null;
}): {
  baseUrl: string;
  apiKey: string | null;
  headers: Record<string, string> | undefined;
  hasCredential: boolean;
  oauth: CodexOAuthState | null;
} {
  let baseUrl = options.fields.baseUrl;
  let apiKey = options.fields.apiKey;
  let headers: Record<string, string> | undefined;
  let hasCredential = Boolean(apiKey && apiKey.trim().length > 0);
  let oauth: CodexOAuthState | null = null;

  if (options.official && !hasCredential) {
    const resolved = resolveCodexOfficialAuth({
      ccswitchDir: options.ccswitchDir,
      codexHomeDir: options.codexHomeDir,
      authBinding: options.authBinding,
    });
    if (resolved?.kind === "chatgpt_oauth") {
      if (!options.fields.explicitBaseUrl || isOfficialOpenAiBaseUrl(baseUrl)) {
        baseUrl = resolved.baseUrl;
      }
      apiKey = resolved.apiKey;
      headers = Object.keys(resolved.headers).length > 0 ? resolved.headers : undefined;
      hasCredential = resolved.hasCredential;
      oauth = resolved.oauth;
    } else if (resolved?.kind === "api_key") {
      apiKey = resolved.apiKey;
      hasCredential = true;
    }
  }

  return { baseUrl, apiKey, headers, hasCredential, oauth };
}

function resolveOfficialModels(
  official: boolean,
  fields: ReturnType<typeof extractCodexFields>,
  cliModels: () => ProviderModel[],
): { models: ProviderModel[]; defaultModel: string | null } {
  let models = fields.models;
  let defaultModel = fields.defaultModel;
  if (official) {
    const preferred = cliModels();
    if (preferred.length > 0) {
      models = preferred;
      if (!defaultModel) defaultModel = preferred[0].id;
    }
  }
  return { models, defaultModel };
}

function readFromSqlite(
  dbPath: string,
  options: CcSwitchLoadOptions = {},
): CcSwitchProviderRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = tableColumns(db, "providers");
    const iconExpr = columns.has("icon") ? "icon" : "NULL";
    const iconColorExpr = columns.has("icon_color") ? "icon_color" : "NULL";
    const metaExpr = columns.has("meta") ? "meta" : "NULL";
    const orderBy = columns.has("sort_index")
      ? "COALESCE(sort_index, 0) ASC, name ASC"
      : "name ASC";
    const rows = db
      .prepare(
        `SELECT id, app_type, name, settings_config, is_current, ${iconExpr} AS icon, ${iconColorExpr} AS icon_color, ${metaExpr} AS meta
         FROM providers
         WHERE lower(COALESCE(app_type, 'codex')) IN ('codex', 'claude')
         ORDER BY CASE lower(COALESCE(app_type, 'codex')) WHEN 'codex' THEN 0 ELSE 1 END, ${orderBy}`,
      )
      .all();
    const timestamp = now();
    const cachePath = codexModelsCachePath(options);
    let cachedCliModels: ProviderModel[] | null = null;
    const cliModels = () => {
      cachedCliModels ??= readCodexCliModels(cachePath);
      return cachedCliModels;
    };
    const records: CcSwitchProviderRecord[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const appType = String(row.app_type ?? "codex").toLowerCase();
      const isClaude = appType === "claude";
      const settings = parseJson(String(row.settings_config)) ?? null;
      const fields = isClaude ? extractClaudeFields(settings) : extractCodexFields(settings);
      const officialMeta = isClaude
        ? { official: false, authBinding: null }
        : parseOfficialCodexMeta(id, row.meta);
      const resolved = isClaude
        ? { models: fields.models, defaultModel: fields.defaultModel }
        : resolveOfficialModels(officialMeta.official, fields, cliModels);
      const { models, defaultModel } = resolved;
      const resolvedAuth = isClaude
        ? {
            baseUrl: fields.baseUrl,
            apiKey: fields.apiKey,
            headers: undefined,
            hasCredential: Boolean(fields.apiKey && fields.apiKey.length > 0),
            oauth: null,
          }
        : resolveOfficialProviderAuth({
            official: officialMeta.official,
            authBinding: officialMeta.authBinding,
            fields,
            ccswitchDir: path.dirname(dbPath),
            codexHomeDir: options.codexHomeDir,
          });
      const apiFormat: ProviderFormat = isClaude
        ? "anthropic"
        : fields.apiFormat ?? "openai-responses";
      const authMode =
        fields.authMode ?? (apiFormat === "anthropic" ? "x-api-key" : "bearer");
      const version = computeConfigVersionWithModels(
        resolvedAuth.baseUrl,
        defaultModel,
        resolvedAuth.apiKey ?? resolvedAuth.oauth?.refreshToken ?? null,
        models,
        `${apiFormat}:${authMode}:${resolvedAuth.oauth?.accountId ?? ""}`,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name: String(row.name),
          source: "ccswitch",
          agentType: isClaude ? "claude_code" : "codex",
          baseUrl: resolvedAuth.baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: resolvedAuth.hasCredential,
          defaultModel,
          models,
          icon: normalizeOptionalStr(row.icon),
          iconColor: normalizeOptionalStr(row.icon_color),
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
          apiFormat,
          authMode,
          ...(resolvedAuth.headers ? { headers: resolvedAuth.headers } : {}),
        },
        apiKey: resolvedAuth.apiKey,
        isCurrent: Number(row.is_current ?? 0) !== 0,
        ...(resolvedAuth.oauth ? { oauth: resolvedAuth.oauth } : {}),
      });
    }
    return records;
  } finally {
    db.close();
  }
}

function readFromJson(
  jsonPath: string,
  options: CcSwitchLoadOptions = {},
): CcSwitchProviderRecord[] {
  const raw = fs.readFileSync(jsonPath, "utf8");
  const root = parseJson<Record<string, unknown>>(raw);
  if (!root || typeof root !== "object") {
    throw new Error("invalid cc-switch config.json");
  }
  const timestamp = now();
  const records: CcSwitchProviderRecord[] = [];
  const cachePath = codexModelsCachePath(options);
  for (const kind of ["codex", "claude"] as const) {
    const direct = root[kind];
    const nested = (root.apps as Record<string, unknown> | undefined)?.[kind];
    const section = (direct ?? nested) as Record<string, unknown> | undefined;
    if (!section || typeof section !== "object" || Array.isArray(section)) {
      continue;
    }
    const currentId = typeof section.current === "string" ? section.current : "";
    const providers = section.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
      continue;
    }
    const isClaude = kind === "claude";
    for (const [id, entryRaw] of Object.entries(providers as Record<string, unknown>)) {
      const entry =
        entryRaw && typeof entryRaw === "object"
          ? (entryRaw as Record<string, unknown>)
          : {};
      const name = typeof entry.name === "string" ? entry.name : id;
      const settings = entry.settingsConfig ?? entry;
      const icon = normalizeOptionalStr(entry.icon);
      const iconColor = normalizeOptionalStr(entry.iconColor ?? entry.icon_color);
      const fields = isClaude ? extractClaudeFields(settings) : extractCodexFields(settings);
      const officialMeta = isClaude
        ? { official: false, authBinding: null }
        : parseOfficialCodexMeta(id, entry.meta);
      const { models, defaultModel } = isClaude
        ? { models: fields.models, defaultModel: fields.defaultModel }
        : resolveOfficialModels(
            officialMeta.official,
            fields,
            () => readCodexCliModels(cachePath),
          );
      const resolvedAuth = isClaude
        ? {
            baseUrl: fields.baseUrl,
            apiKey: fields.apiKey,
            headers: undefined,
            hasCredential: Boolean(fields.apiKey && fields.apiKey.length > 0),
            oauth: null,
          }
        : resolveOfficialProviderAuth({
            official: officialMeta.official,
            authBinding: officialMeta.authBinding,
            fields,
            ccswitchDir: path.dirname(jsonPath),
            codexHomeDir: options.codexHomeDir,
          });
      const apiFormat: ProviderFormat = isClaude
        ? "anthropic"
        : fields.apiFormat ?? "openai-responses";
      const authMode =
        fields.authMode ?? (apiFormat === "anthropic" ? "x-api-key" : "bearer");
      const version = computeConfigVersionWithModels(
        resolvedAuth.baseUrl,
        defaultModel,
        resolvedAuth.apiKey ?? resolvedAuth.oauth?.refreshToken ?? null,
        models,
        `${apiFormat}:${authMode}:${resolvedAuth.oauth?.accountId ?? ""}`,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name,
          source: "ccswitch",
          agentType: isClaude ? "claude_code" : "codex",
          baseUrl: resolvedAuth.baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: resolvedAuth.hasCredential,
          defaultModel,
          models,
          icon,
          iconColor,
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
          apiFormat,
          authMode,
          ...(resolvedAuth.headers ? { headers: resolvedAuth.headers } : {}),
        },
        apiKey: resolvedAuth.apiKey,
        isCurrent: currentId === id,
        ...(resolvedAuth.oauth ? { oauth: resolvedAuth.oauth } : {}),
      });
    }
  }
  return records;
}

function pushUniqueModel(models: ProviderModel[], candidate: ProviderModel): void {
  const id = candidate.id.trim();
  if (id.length === 0) return;
  const existing = models.find((model) => model.id === id);
  if (existing) {
    if (existing.displayName == null && candidate.displayName != null) {
      existing.displayName = candidate.displayName;
    }
    if (existing.reasoningLevels.length === 0 && candidate.reasoningLevels.length > 0) {
      existing.reasoningLevels = candidate.reasoningLevels;
    }
    if (existing.contextWindow == null && candidate.contextWindow != null) {
      existing.contextWindow = candidate.contextWindow;
    }
    if (
      existing.autoCompactTokenLimit == null &&
      candidate.autoCompactTokenLimit != null
    ) {
      existing.autoCompactTokenLimit = candidate.autoCompactTokenLimit;
    }
    if (existing.source == null && candidate.source != null) {
      existing.source = candidate.source;
    }
    return;
  }
  models.push({
    id,
    displayName:
      candidate.displayName && candidate.displayName.trim().length > 0
        ? candidate.displayName.trim()
        : null,
    reasoningLevels: candidate.reasoningLevels,
    contextWindow:
      candidate.contextWindow && candidate.contextWindow > 0
        ? candidate.contextWindow
        : null,
    autoCompactTokenLimit:
      candidate.autoCompactTokenLimit && candidate.autoCompactTokenLimit > 0
        ? candidate.autoCompactTokenLimit
        : null,
    ...(candidate.source ? { source: candidate.source } : {}),
  });
}

function parseModelEntry(entry: unknown): ProviderModel | null {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (trimmed.length === 0) return null;
    return {
      id: trimmed,
      displayName: null,
      reasoningLevels: [],
      contextWindow: null,
      autoCompactTokenLimit: null,
    };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const object = entry as Record<string, unknown>;
  const rawId = object.model ?? object.slug ?? object.id;
  if (typeof rawId !== "string" || rawId.trim().length === 0) return null;
  const id = rawId.trim();
  const displayName =
    typeof object.displayName === "string"
      ? object.displayName.trim() || null
      : typeof object.display_name === "string"
        ? object.display_name.trim() || null
        : typeof object.name === "string"
          ? object.name.trim() || null
          : null;
  const reasoningLevels =
    Array.isArray(object.reasoningLevels)
      ? object.reasoningLevels
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().toLowerCase())
          .filter((value) => value.length > 0)
      : Array.isArray(object.reasoning_levels)
        ? object.reasoning_levels
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim().toLowerCase())
            .filter((value) => value.length > 0)
        : [];
  const contextWindowValue =
    object.contextWindow ??
    object.context_window ??
    object.maxContextWindow ??
    object.max_context_window;
  const contextWindow =
    typeof contextWindowValue === "number" && contextWindowValue > 0
      ? contextWindowValue
      : null;
  const autoValue = object.autoCompactTokenLimit ?? object.auto_compact_token_limit;
  const autoCompactTokenLimit =
    typeof autoValue === "number" && autoValue > 0 ? autoValue : null;
  return {
    id,
    displayName,
    reasoningLevels,
    contextWindow,
    autoCompactTokenLimit,
  };
}

/** Extracts base_url, model, api_key and configured models from a CC Switch
 * Codex settingsConfig (auth/config TOML or flat JSON fields). */
export interface ExtractedProviderFields {
  baseUrl: string;
  explicitBaseUrl?: boolean;
  defaultModel: string | null;
  apiKey: string | null;
  models: ProviderModel[];
  apiFormat?: ProviderFormat;
  authMode?: "bearer" | "x-api-key" | "none";
}

function normalizeAuthMode(value: unknown): "bearer" | "x-api-key" | "none" | undefined {
  if (value === "bearer" || value === "x-api-key" || value === "none") return value;
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  if (lower === "bearer" || lower === "authorization") return "bearer";
  if (lower === "x-api-key" || lower === "apikey" || lower === "api_key") return "x-api-key";
  if (lower === "none") return "none";
  return undefined;
}

function normalizeFormat(value: unknown): ProviderFormat | undefined {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  if (!lower) return undefined;
  if (lower.includes("anthropic") || lower === "messages") return "anthropic";
  if (lower.includes("chat") && !lower.includes("responses")) return "openai-chat";
  if (lower.includes("responses")) return "openai-responses";
  return undefined;
}

function collectModels(settings: Record<string, unknown>): ProviderModel[] {
  const models: ProviderModel[] = [];
  const catalog = settings.modelCatalog;
  if (catalog && typeof catalog === "object") {
    const catalogModels = (catalog as Record<string, unknown>).models;
    if (Array.isArray(catalogModels)) {
      for (const entry of catalogModels) {
        const model = parseModelEntry(entry);
        if (model) pushUniqueModel(models, model);
      }
    }
  }
  if (Array.isArray(settings.models)) {
    for (const entry of settings.models) {
      const model = parseModelEntry(entry);
      if (model) pushUniqueModel(models, model);
    }
  }
  return models;
}

/** Extracts base_url, model, api_key, models and protocol from a CC Switch Codex settingsConfig. */
export function extractCodexFields(settings: unknown): ExtractedProviderFields {
  const object =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>)
      : {};
  let baseUrl =
    typeof object.baseUrl === "string"
      ? object.baseUrl
      : typeof object.base_url === "string"
        ? object.base_url
        : "";
  let defaultModel =
    typeof object.model === "string"
      ? object.model.trim() || null
      : typeof object.defaultModel === "string"
        ? object.defaultModel.trim() || null
        : null;
  let apiKey: string | null = null;
  const auth = object.auth;
  if (auth && typeof auth === "object") {
    const authObject = auth as Record<string, unknown>;
    const value = authObject.OPENAI_API_KEY ?? authObject.apiKey;
    if (typeof value === "string") apiKey = value;
  }
  if (apiKey === null && typeof object.apiKey === "string") apiKey = object.apiKey;
  if (apiKey === null && typeof object.api_key === "string") apiKey = object.api_key;

  let models = collectModels(object);
  let apiFormat = normalizeFormat(object.apiFormat ?? object.wire_api ?? object.wireApi);
  let authMode = normalizeAuthMode(object.authMode ?? object.authScheme);

  const configToml = object.config;
  if (typeof configToml === "string") {
    try {
      const document = parseToml(configToml) as Record<string, unknown>;
      if (defaultModel === null) {
        const model = document.model;
        if (typeof model === "string" && model.trim().length > 0) {
          defaultModel = model.trim();
        }
      }
      const providerKey = document.model_provider;
      const providers = document.model_providers;
      if (
        typeof providerKey === "string" &&
        providers &&
        typeof providers === "object"
      ) {
        const provider = (providers as Record<string, unknown>)[providerKey];
        if (provider && typeof provider === "object") {
          const providerObject = provider as Record<string, unknown>;
          if (baseUrl.length === 0 && typeof providerObject.base_url === "string") {
            baseUrl = providerObject.base_url;
          }
          if (!apiFormat) {
            apiFormat = normalizeFormat(providerObject.wire_api);
          }
        }
      }
      if (!apiFormat) {
        apiFormat = normalizeFormat(document.wire_api);
      }
      if (apiKey === null) {
        const key = document.api_key;
        if (typeof key === "string") apiKey = key;
      }
      if (models.length === 0) {
        const tui = document.tui;
        if (tui && typeof tui === "object") {
          const nux = (tui as Record<string, unknown>).model_availability_nux;
          if (nux && typeof nux === "object") {
            for (const key of Object.keys(nux as Record<string, unknown>)) {
              pushUniqueModel(models, {
                id: key,
                displayName: null,
                reasoningLevels: [],
                contextWindow: null,
                autoCompactTokenLimit: null,
              });
            }
          }
        }
      }
    } catch {
      // A malformed embedded TOML is treated like missing optional data.
    }
  }

  if (defaultModel !== null) {
    const index = models.findIndex((model) => model.id === defaultModel);
    if (index > 0) {
      const [item] = models.splice(index, 1);
      models.unshift(item);
    } else if (index === -1) {
      models.unshift({
        id: defaultModel,
        displayName: null,
        reasoningLevels: [],
        contextWindow: null,
        autoCompactTokenLimit: null,
      });
    }
  } else if (models.length > 0) {
    defaultModel = models[0].id;
  }

  const explicitBaseUrl = baseUrl.trim().length > 0;
  if (!explicitBaseUrl) {
    baseUrl = "https://api.openai.com/v1";
  }
  return {
    baseUrl,
    explicitBaseUrl,
    defaultModel,
    apiKey,
    models,
    apiFormat: apiFormat ?? "openai-responses",
    authMode: authMode ?? "bearer",
  };
}

export function parseClaudeModelSpec(raw: string): {
  id: string;
  contextWindow: number | null;
} {
  const trimmed = raw.trim();
  const match = /^(.*?)\s*\[([^\]]+)\]\s*$/u.exec(trimmed);
  if (!match) return { id: trimmed, contextWindow: null };
  const id = match[1].trim() || trimmed;
  const tag = match[2].trim().toLowerCase();
  let contextWindow: number | null = null;
  if (tag === "1m") {
    contextWindow = 1_048_576;
  } else {
    const size = /^(\d+(?:\.\d+)?)\s*([km])$/u.exec(tag);
    if (size) {
      contextWindow = Math.round(
        Number(size[1]) * (size[2] === "m" ? 1_048_576 : 1024),
      );
    }
  }
  return { id, contextWindow };
}

const CLAUDE_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
] as const;

const CLAUDE_MODEL_NAME_PAIRS: Array<[string, string]> = [
  ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"],
  ["ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"],
  ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"],
  ["ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"],
];

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Extracts Claude Code (Anthropic Messages) provider fields and model list. */
export function extractClaudeFields(settings: unknown): ExtractedProviderFields {
  const object =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const env =
    object.env && typeof object.env === "object" && !Array.isArray(object.env)
      ? (object.env as Record<string, unknown>)
      : {};
  const rawUrl =
    object.baseUrl ??
    object.base_url ??
    env.ANTHROPIC_BASE_URL ??
    env.ANTHROPIC_BASEURL;
  let baseUrl = trimmedString(rawUrl) ?? "";
  let apiKey: string | null = null;
  let authMode = normalizeAuthMode(object.authMode ?? object.authScheme);
  const apiKeyValue = trimmedString(env.ANTHROPIC_API_KEY ?? env.apiKey);
  const authTokenValue = trimmedString(
    env.ANTHROPIC_AUTH_TOKEN ?? object.apiKey ?? object.api_key,
  );
  if (!authMode && apiKeyValue) {
    apiKey = apiKeyValue;
    authMode = "x-api-key";
  } else if (authTokenValue) {
    apiKey = authTokenValue;
    if (!authMode) authMode = "bearer";
  } else if (apiKeyValue) {
    apiKey = apiKeyValue;
  }

  const nameByModel = new Map<string, string>();
  for (const [modelKey, nameKey] of CLAUDE_MODEL_NAME_PAIRS) {
    const rawModel = trimmedString(env[modelKey]);
    const displayName = trimmedString(env[nameKey]);
    if (rawModel && displayName) {
      nameByModel.set(rawModel.toLowerCase(), displayName);
    }
  }

  const declaredModels = collectModels(object);
  const models: ProviderModel[] = [];
  for (const model of declaredModels) pushUniqueModel(models, model);
  const seenIds = new Set(models.map((model) => model.id.toLowerCase()));
  const rawModelIds = new Map<string, string>();
  const addModel = (rawId: string | null): void => {
    if (!rawId) return;
    const rawKey = rawId.toLowerCase();
    const spec = parseClaudeModelSpec(rawId);
    const key = spec.id.toLowerCase();
    const displayName = nameByModel.get(rawKey) ?? null;
    if (seenIds.has(key)) {
      const existing = models.find((model) => model.id.toLowerCase() === key);
      if (existing) {
        if (existing.displayName == null && displayName) existing.displayName = displayName;
        if (existing.contextWindow == null && spec.contextWindow != null) {
          existing.contextWindow = spec.contextWindow;
        }
      }
      return;
    }
    seenIds.add(key);
    rawModelIds.set(key, spec.id);
    pushUniqueModel(models, {
      id: spec.id,
      displayName,
      reasoningLevels: [],
      contextWindow: spec.contextWindow,
      autoCompactTokenLimit: null,
    });
  };

  const rawDefault =
    trimmedString(object.defaultModel) ??
    trimmedString(object.model) ??
    trimmedString(env.ANTHROPIC_MODEL) ??
    trimmedString(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
  addModel(rawDefault);
  for (const key of CLAUDE_MODEL_ENV_KEYS) {
    addModel(trimmedString(env[key]));
  }
  let defaultModel = rawDefault ? parseClaudeModelSpec(rawDefault).id : null;
  if (defaultModel) {
    if (!models.some((model) => model.id.toLowerCase() === defaultModel!.toLowerCase())) {
      addModel(defaultModel);
      defaultModel = parseClaudeModelSpec(defaultModel).id;
    }
    const index = models.findIndex(
      (model) => model.id.toLowerCase() === defaultModel!.toLowerCase(),
    );
    if (index > 0) {
      const [item] = models.splice(index, 1);
      models.unshift(item);
    }
    defaultModel = models[0]?.id ?? defaultModel;
  } else if (models.length > 0) {
    defaultModel = models[0].id;
  }
  if (!baseUrl) baseUrl = "https://api.anthropic.com";
  return {
    baseUrl,
    defaultModel,
    apiKey,
    models,
    apiFormat: "anthropic",
    authMode,
  };
}

export function providerFromCcSwitch(record: CcSwitchProviderRecord): Provider {
  return record.provider;
}
