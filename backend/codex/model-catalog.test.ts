import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildCatalogPayload, resolveCodexHome, writeRuntimeModelCatalog } from "./model-catalog";
import type { ProviderModel } from "../types";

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

function model(overrides: Partial<ProviderModel> = {}): ProviderModel {
  return {
    id: "deepseek-flash",
    displayName: "DeepSeek V4 Flash",
    reasoningLevels: ["low", "high"],
    contextWindow: 1_048_576,
    autoCompactTokenLimit: null,
    ...overrides,
  };
}

describe("runtime model catalog", () => {
  it("returns null when no model defines a context window", () => {
    expect(buildCatalogPayload([model({ contextWindow: null })], null)).toBeNull();
  });

  it("merges the models cache and overrides the provider window", () => {
    const home = tempDir("orbit-catalog-home-");
    fs.writeFileSync(
      path.join(home, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.1-sol",
            display_name: "GPT 6.1 Sol",
            context_window: 500_000,
            effective_context_window_percent: 95,
            auto_compact_token_limit: 450_000,
            supported_reasoning_levels: [{ effort: "medium", description: "m" }],
            default_reasoning_level: "medium",
            base_instructions: "codex-base-instructions",
          },
        ],
      }),
    );
    const payload = buildCatalogPayload([model()], home)!;
    const entries = payload.models as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    const flash = entries.find((entry) => entry.slug === "deepseek-flash")!;
    expect(flash.context_window).toBe(1_048_576);
    expect(flash.max_context_window).toBe(1_048_576);
    expect(flash.auto_compact_token_limit).toBe(943_718);
    expect(flash.base_instructions).toBe("codex-base-instructions");
    expect(flash.display_name).toBe("DeepSeek V4 Flash");
    expect(flash.supported_reasoning_levels).toEqual([
      { effort: "low", description: "low reasoning depth" },
      { effort: "high", description: "high reasoning depth" },
    ]);
  });

  it("writes and cleans up a temporary catalog file", () => {
    const catalog = writeRuntimeModelCatalog("rt-test-merge", [model()], null)!;
    expect(catalog).not.toBeNull();
    const parsed = JSON.parse(fs.readFileSync(catalog.path, "utf8")) as {
      models: unknown[];
    };
    expect(parsed.models).toHaveLength(1);
    catalog.cleanup();
    expect(fs.existsSync(catalog.path)).toBe(false);
  });

  it("resolves CODEX_HOME from env overrides first", () => {
    expect(resolveCodexHome({ CODEX_HOME: " /tmp/custom-home " })).toBe(
      "/tmp/custom-home",
    );
    expect(resolveCodexHome({})).toContain(".codex");
  });
});
