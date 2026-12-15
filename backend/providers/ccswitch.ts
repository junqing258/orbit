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
import { isFileSync, now, parseJson } from "../util";

export type { CcSwitchProviderRecord, CcSwitchStatus } from "../types";
import { parse as parseToml } from "smol-toml";

export interface CcSwitchLoadResult {
  status: CcSwitchStatus;
  records: CcSwitchProviderRecord[];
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

export function loadCcswitchCodexProviders(): CcSwitchLoadResult {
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
  return loadCcswitchFromDir(dir);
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

export function loadCcswitchFromDir(dir: string): CcSwitchLoadResult {
  if (!fs.existsSync(dir)) {
    return { status: emptyStatus(dir), records: [] };
  }
  const dbPath = path.join(dir, "cc-switch.db");
  if (isFileSync(dbPath)) {
    try {
      const records = readFromSqlite(dbPath);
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
      const records = readFromJson(jsonPath);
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

function readFromSqlite(dbPath: string): CcSwitchProviderRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = tableColumns(db, "providers");
    const iconExpr = columns.has("icon") ? "icon" : "NULL";
    const iconColorExpr = columns.has("icon_color") ? "icon_color" : "NULL";
    const orderBy = columns.has("sort_index")
      ? "COALESCE(sort_index, 0) ASC, name ASC"
      : "name ASC";
    const rows = db
      .prepare(
        `SELECT id, app_type, name, settings_config, is_current, ${iconExpr} AS icon, ${iconColorExpr} AS icon_color
         FROM providers
         ORDER BY ${orderBy}`,
      )
      .all();
    const timestamp = now();
    const records: CcSwitchProviderRecord[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const appType = String(row.app_type ?? "codex").toLowerCase();
      const isClaude = appType.includes("claude");
      const settings = parseJson(String(row.settings_config)) ?? null;
      const fields = isClaude ? extractClaudeFields(settings) : extractCodexFields(settings);
      const apiFormat = isClaude
        ? "anthropic"
        : appType === "codex"
          ? fields.apiFormat ?? "openai-responses"
          : fields.apiFormat && fields.apiFormat !== "openai-responses"
            ? fields.apiFormat
            : "openai-chat";
      const authMode = fields.authMode ?? (apiFormat === "anthropic" ? "x-api-key" : "bearer");
      const version = computeConfigVersionWithModels(
        fields.baseUrl,
        fields.defaultModel,
        fields.apiKey,
        fields.models,
        `${apiFormat}:${authMode}`,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name: String(row.name),
          source: "ccswitch",
          agentType: isClaude ? "claude_code" : "codex",
          baseUrl: fields.baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: Boolean(fields.apiKey && fields.apiKey.length > 0),
          defaultModel: fields.defaultModel,
          models: fields.models,
          icon: normalizeOptionalStr(row.icon),
          iconColor: normalizeOptionalStr(row.icon_color),
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
          apiFormat: apiFormat as ProviderFormat,
          authMode,
        },
        apiKey: fields.apiKey,
        isCurrent: Number(row.is_current ?? 0) !== 0,
      });
    }
    return records;
  } finally {
    db.close();
  }
}

function readFromJson(jsonPath: string): CcSwitchProviderRecord[] {
  const raw = fs.readFileSync(jsonPath, "utf8");
  const root = parseJson<Record<string, unknown>>(raw);
  if (!root || typeof root !== "object") {
    throw new Error("invalid cc-switch config.json");
  }
  const timestamp = now();
  const records: CcSwitchProviderRecord[] = [];
  const sections: Array<{ kind: "codex" | "claude"; section: Record<string, unknown> }> = [];
  for (const kind of ["codex", "claude"] as const) {
    const direct = root[kind];
    const nested = (root.apps as Record<string, unknown> | undefined)?.[kind];
    const section = (direct ?? nested) as Record<string, unknown> | undefined;
    if (section && typeof section === "object") sections.push({ kind, section });
  }
  for (const { kind, section } of sections) {
    const currentId = typeof section.current === "string" ? section.current : "";
    const providers = section.providers;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) continue;
    for (const [id, entryRaw] of Object.entries(providers as Record<string, unknown>)) {
      const entry =
        entryRaw && typeof entryRaw === "object"
          ? (entryRaw as Record<string, unknown>)
          : {};
      const name = typeof entry.name === "string" ? entry.name : id;
      const settings = entry.settingsConfig ?? entry;
      const icon = normalizeOptionalStr(entry.icon);
      const iconColor = normalizeOptionalStr(entry.iconColor ?? entry.icon_color);
      const fields = kind === "claude" ? extractClaudeFields(settings) : extractCodexFields(settings);
      const apiFormat =
        kind === "claude"
          ? "anthropic"
          : fields.apiFormat ?? "openai-responses";
      const authMode = fields.authMode ?? (apiFormat === "anthropic" ? "x-api-key" : "bearer");
      const version = computeConfigVersionWithModels(
        fields.baseUrl,
        fields.defaultModel,
        fields.apiKey,
        fields.models,
        `${apiFormat}:${authMode}`,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name,
          source: "ccswitch",
          agentType: kind === "claude" ? "claude_code" : "codex",
          baseUrl: fields.baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: Boolean(fields.apiKey && fields.apiKey.length > 0),
          defaultModel: fields.defaultModel,
          models: fields.models,
          icon,
          iconColor,
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
          apiFormat: apiFormat as ProviderFormat,
          authMode,
        },
        apiKey: fields.apiKey,
        isCurrent: currentId === id,
      });
    }
  }
  return records;
}

/** Loads fallback models for the default Codex environment by reading
 * `~/.codex/config.toml` and appending standard Codex presets. */
export function loadDefaultEnvCodexModels(): ProviderModel[] {
  const models: ProviderModel[] = [];
  const configPath = path.join(os.homedir(), ".codex", "config.toml");
  if (fs.existsSync(configPath)) {
    try {
      const document = parseToml(fs.readFileSync(configPath, "utf8")) as Record<
        string,
        unknown
      >;
      const model = document.model;
      if (typeof model === "string" && model.trim().length > 0) {
        pushUniqueModel(models, {
          id: model.trim(),
          displayName: null,
          reasoningLevels: [],
          contextWindow: null,
          autoCompactTokenLimit: null,
        });
      }
      extractTomlNuxModels(document, models);
    } catch {
      // Invalid user config never prevents startup.
    }
  }
  for (const preset of ["gpt-5.3-codex", "gpt-5.4", "o3"]) {
    pushUniqueModel(models, {
      id: preset,
      displayName: null,
      reasoningLevels: [],
      contextWindow: null,
      autoCompactTokenLimit: null,
    });
  }
  return models;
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

function extractTomlNuxModels(
  document: Record<string, unknown>,
  models: ProviderModel[],
): void {
  const tui = document.tui;
  if (!tui || typeof tui !== "object") return;
  const nux = (tui as Record<string, unknown>).model_availability_nux;
  if (!nux || typeof nux !== "object") return;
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

/** Extracts base_url, model, api_key and configured models from a CC Switch
 * Codex settingsConfig (auth/config TOML or flat JSON fields). */
export interface ExtractedProviderFields {
  baseUrl: string;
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
      if (baseUrl.length === 0) {
        const providerKey = document.model_provider;
        const providers = document.model_providers;
        if (
          typeof providerKey === "string" &&
          providers &&
          typeof providers === "object"
        ) {
          const provider = (providers as Record<string, unknown>)[providerKey];
          if (provider && typeof provider === "object") {
            const url = (provider as Record<string, unknown>).base_url;
            if (typeof url === "string") baseUrl = url;
            if (!apiFormat) {
              apiFormat = normalizeFormat((provider as Record<string, unknown>).wire_api);
            }
          }
        }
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

  if (baseUrl.length === 0) {
    baseUrl = "https://api.openai.com/v1";
  }
  return {
    baseUrl,
    defaultModel,
    apiKey,
    models,
    apiFormat: apiFormat ?? "openai-responses",
    authMode: authMode ?? "bearer",
  };
}

/** Extracts Claude (Anthropic Messages) provider fields from CC Switch settings. */
export function extractClaudeFields(settings: unknown): ExtractedProviderFields {
  const object =
    settings && typeof settings === "object"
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
  let baseUrl = typeof rawUrl === "string" ? rawUrl.trim() : "";
  let apiKey: string | null = null;
  let authMode = normalizeAuthMode(object.authMode ?? object.authScheme);
  const apiKeyValue = env.ANTHROPIC_API_KEY ?? env.apiKey;
  const authTokenValue = env.ANTHROPIC_AUTH_TOKEN ?? object.apiKey ?? object.api_key;
  if (!authMode && typeof apiKeyValue === "string" && apiKeyValue.trim()) {
    apiKey = apiKeyValue.trim();
    authMode = "x-api-key";
  } else if (typeof authTokenValue === "string" && authTokenValue.trim()) {
    apiKey = authTokenValue.trim();
    if (!authMode) authMode = "bearer";
  } else if (typeof apiKeyValue === "string" && apiKeyValue.trim()) {
    apiKey = apiKeyValue.trim();
  }
  const rawModel =
    object.defaultModel ??
    object.model ??
    env.ANTHROPIC_MODEL ??
    env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  let defaultModel =
    typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : null;
  let models = collectModels(object);
  if (defaultModel) {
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
