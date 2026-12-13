import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  CcSwitchProviderRecord,
  CcSwitchStatus,
  Provider,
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
    const rows = db
      .prepare(
        `SELECT id, name, settings_config, is_current, ${iconExpr} AS icon, ${iconColorExpr} AS icon_color
         FROM providers
         WHERE LOWER(app_type) = 'codex'
         ORDER BY COALESCE(sort_index, 0) ASC, name ASC`,
      )
      .all();
    const timestamp = now();
    const records: CcSwitchProviderRecord[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const name = String(row.name);
      const settings = parseJson(String(row.settings_config)) ?? null;
      const isCurrent = Number(row.is_current ?? 0) !== 0;
      const icon = normalizeOptionalStr(row.icon);
      const iconColor = normalizeOptionalStr(row.icon_color);
      const { baseUrl, defaultModel, apiKey, models } = extractCodexFields(settings);
      const version = computeConfigVersionWithModels(
        baseUrl,
        defaultModel,
        apiKey,
        models,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name,
          source: "ccswitch",
          agentType: "codex",
          baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: Boolean(apiKey && apiKey.length > 0),
          defaultModel,
          models,
          icon,
          iconColor,
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
        },
        apiKey,
        isCurrent,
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
  const codexSection =
    (root.codex as Record<string, unknown> | undefined) ??
    ((root.apps as Record<string, unknown> | undefined)?.codex as
      | Record<string, unknown>
      | undefined);
  if (!codexSection) return [];
  const currentId = typeof codexSection.current === "string" ? codexSection.current : "";
  const timestamp = now();
  const records: CcSwitchProviderRecord[] = [];
  const providers = codexSection.providers;
  if (providers && typeof providers === "object" && !Array.isArray(providers)) {
    for (const [id, entryRaw] of Object.entries(providers as Record<string, unknown>)) {
      const entry =
        entryRaw && typeof entryRaw === "object"
          ? (entryRaw as Record<string, unknown>)
          : {};
      const name = typeof entry.name === "string" ? entry.name : id;
      const settings = entry.settingsConfig ?? entry;
      const icon = normalizeOptionalStr(entry.icon);
      const iconColor = normalizeOptionalStr(entry.iconColor ?? entry.icon_color);
      const { baseUrl, defaultModel, apiKey, models } = extractCodexFields(settings);
      const version = computeConfigVersionWithModels(
        baseUrl,
        defaultModel,
        apiKey,
        models,
      );
      records.push({
        provider: {
          id: `ccswitch:${id}`,
          name,
          source: "ccswitch",
          agentType: "codex",
          baseUrl,
          credentialRef: `ccswitch:readonly:${id}`,
          hasCredential: Boolean(apiKey && apiKey.length > 0),
          defaultModel,
          models,
          icon,
          iconColor,
          configVersion: version,
          enabled: true,
          updatedAt: timestamp,
        },
        apiKey,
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
export function extractCodexFields(settings: unknown): {
  baseUrl: string;
  defaultModel: string | null;
  apiKey: string | null;
  models: ProviderModel[];
} {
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

  const models: ProviderModel[] = [];
  let hasExplicitCatalog = false;
  const catalog = object.modelCatalog;
  if (catalog && typeof catalog === "object") {
    const catalogModels = (catalog as Record<string, unknown>).models;
    if (Array.isArray(catalogModels)) {
      for (const entry of catalogModels) {
        const model = parseModelEntry(entry);
        if (model) {
          hasExplicitCatalog = true;
          pushUniqueModel(models, model);
        }
      }
    }
  }
  if (Array.isArray(object.models)) {
    for (const entry of object.models) {
      const model = parseModelEntry(entry);
      if (model) {
        hasExplicitCatalog = true;
        pushUniqueModel(models, model);
      }
    }
  }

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
          }
        }
      }
      if (apiKey === null) {
        const key = document.api_key;
        if (typeof key === "string") apiKey = key;
      }
      if (!hasExplicitCatalog) {
        extractTomlNuxModels(document, models);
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
  return { baseUrl, defaultModel, apiKey, models };
}

export function providerFromCcSwitch(record: CcSwitchProviderRecord): Provider {
  return record.provider;
}
