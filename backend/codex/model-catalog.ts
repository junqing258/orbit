import fs from "node:fs";
import path from "node:path";

import type { ProviderModel } from "../types";
import { errorMessage, tempDir, uniqueTempPath } from "../util";

export interface RuntimeModelCatalog {
  path: string;
  pathString(): string;
  cleanup(): void;
}

function sanitizeFilenameComponent(raw: string): string {
  return [...raw]
    .map((ch) => (/[A-Za-z0-9_-]/.test(ch) ? ch : "_"))
    .join("");
}

export function resolveCodexHome(
  envOverrides: Record<string, string>,
): string | null {
  const configured = envOverrides.CODEX_HOME;
  if (configured && configured.trim().length > 0) {
    return configured.trim();
  }
  const environment = process.env.CODEX_HOME;
  if (environment && environment.trim().length > 0) {
    return environment.trim();
  }
  const home = process.env.HOME;
  return home ? path.join(home, ".codex") : null;
}

function readModelsArray(target: string): Record<string, unknown>[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Record<
      string,
      unknown
    >;
    const models = parsed.models;
    if (!Array.isArray(models)) return [];
    return models.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

function minimalModelTemplate(): Record<string, unknown> {
  return {
    slug: "custom-model",
    display_name: "Custom Model",
    context_window: 272_000,
    max_context_window: 272_000,
    effective_context_window_percent: 95,
    auto_compact_token_limit: 244_800,
    supported_reasoning_levels: [
      { effort: "low", description: "Fast responses with lighter reasoning" },
      { effort: "medium", description: "Balanced reasoning depth" },
      {
        effort: "high",
        description: "Deep reasoning for complex tasks",
      },
    ],
    default_reasoning_level: "medium",
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority: 1,
    minimal_client_version: "0.1.0",
    base_instructions: "",
    truncation_policy: { mode: "tokens", limit: 10_000 },
    supports_reasoning_summaries: true,
    supports_parallel_tool_calls: true,
    support_verbosity: false,
    experimental_supported_tools: [],
  };
}

function pickFallbackTemplate(
  modelsCache: Record<string, unknown>[],
): Record<string, unknown> {
  const withInstructions = modelsCache.find((item) => {
    const instructions = item.base_instructions;
    return typeof instructions === "string" && instructions.trim().length > 0;
  });
  if (withInstructions) return { ...withInstructions };
  const first = modelsCache[0];
  if (first) return { ...first };
  return minimalModelTemplate();
}

export function buildCatalogPayload(
  models: ProviderModel[],
  codexHome: string | null,
): { models: unknown[] } | null {
  const configured = models.filter(
    (model) => model.contextWindow !== null && model.contextWindow !== undefined && model.contextWindow > 0,
  );
  if (configured.length === 0) return null;

  const catalogModels: Record<string, unknown>[] = codexHome
    ? readModelsArray(path.join(codexHome, "models_cache.json"))
    : [];
  const ccSwitchBySlug = new Map<string, Record<string, unknown>>();
  if (codexHome) {
    for (const item of readModelsArray(
      path.join(codexHome, "cc-switch-model-catalog.json"),
    )) {
      const slug = item.slug;
      if (typeof slug === "string" && slug.trim().length > 0) {
        ccSwitchBySlug.set(slug.trim(), { ...item });
      }
    }
  }
  const fallbackTemplate = pickFallbackTemplate(catalogModels);

  for (const model of configured) {
    const contextWindow = model.contextWindow as number;
    const existingIndex = catalogModels.findIndex(
      (item) => typeof item.slug === "string" && item.slug === model.id,
    );
    const existing = existingIndex >= 0 ? catalogModels[existingIndex] : null;
    const entry: Record<string, unknown> =
      ccSwitchBySlug.get(model.id) ??
      (existing ? { ...existing } : { ...fallbackTemplate });
    entry.slug = model.id;
    const displayName = model.displayName?.trim();
    if (displayName) {
      entry.display_name = displayName;
    } else if (
      typeof entry.display_name !== "string" ||
      entry.display_name.trim().length === 0
    ) {
      entry.display_name = model.id;
    }
    entry.context_window = contextWindow;
    entry.max_context_window = contextWindow;
    const effective = entry.effective_context_window_percent;
    if (
      typeof effective !== "number" ||
      !(effective > 0 && effective <= 100)
    ) {
      entry.effective_context_window_percent = 95;
    }
    const autoCompact =
      model.autoCompactTokenLimit && model.autoCompactTokenLimit > 0
        ? model.autoCompactTokenLimit
        : Math.floor((contextWindow * 90) / 100);
    entry.auto_compact_token_limit = autoCompact;
    entry.visibility = "list";
    entry.supported_in_api = true;

    if (model.reasoningLevels.length > 0) {
      entry.supported_reasoning_levels = model.reasoningLevels.map((effort) => ({
        effort,
        description: `${effort} reasoning depth`,
      }));
      const currentDefault =
        typeof entry.default_reasoning_level === "string"
          ? entry.default_reasoning_level
          : null;
      const chosenDefault =
        (currentDefault &&
        model.reasoningLevels.some((level) => level === currentDefault)
          ? currentDefault
          : null) ??
        model.reasoningLevels.find((level) => level === "medium") ??
        model.reasoningLevels[0];
      entry.default_reasoning_level = chosenDefault;
    }

    if (existingIndex >= 0) {
      catalogModels[existingIndex] = entry;
    } else {
      catalogModels.push(entry);
    }
  }
  return { models: catalogModels };
}

/** Synthesizes a temporary Codex-compatible `model_catalog_json` file for a
 * runtime when its provider supplies explicit context-window metadata. */
export function writeRuntimeModelCatalog(
  runtimeId: string,
  models: ProviderModel[],
  codexHome: string | null,
): RuntimeModelCatalog | null {
  const payload = buildCatalogPayload(models, codexHome);
  if (!payload) return null;
  const filename = `orbit-codex-model-catalog-${sanitizeFilenameComponent(runtimeId)}.json`;
  const target = uniqueTempPath(filename.replace(/\.json$/, ""), ".json");
  try {
    fs.writeFileSync(target, JSON.stringify(payload));
  } catch (error) {
    throw new Error(`write runtime model catalog failed: ${errorMessage(error)}`);
  }
  let cleaned = false;
  return {
    path: target,
    pathString() {
      return target;
    },
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      try {
        fs.unlinkSync(target);
      } catch {
        // Already removed.
      }
    },
  };
}

export function ensureTempDirectory(): string {
  return tempDir();
}
