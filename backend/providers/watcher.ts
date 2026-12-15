import fs from "node:fs";
import path from "node:path";

import { defaultCcswitchDir, loadCcswitchFromDir, type CcSwitchLoadResult } from "./ccswitch";
import { defaultCodexHomeDir } from "./codex-oauth";

export interface CcswitchWatcher {
  close(): void;
}

const CODEX_WATCHED_FILES = new Set(["auth.json", "models_cache.json", "version.json"]);

/** Watches `~/.cc-switch` (and `~/.codex` auth/models files) for changes with a 300ms debounce. */
export function spawnCcswitchWatcher(
  onRefresh: (loaded: CcSwitchLoadResult) => void,
): CcswitchWatcher | null {
  const dir = defaultCcswitchDir();
  if (!dir || !fs.existsSync(dir)) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const watchers: fs.FSWatcher[] = [];
  const scheduleRefresh = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const result = loadCcswitchFromDir(dir);
      if (result.status.lastError === null) {
        onRefresh(result);
      }
    }, 300);
  };
  try {
    const ccWatcher = fs.watch(dir, { persistent: false }, scheduleRefresh);
    ccWatcher.on("error", () => {
      // Soft failure: the explicit refresh command still works.
    });
    watchers.push(ccWatcher);
  } catch {
    return null;
  }
  const codexDir = defaultCodexHomeDir();
  if (codexDir && fs.existsSync(codexDir)) {
    try {
      const codexWatcher = fs.watch(codexDir, { persistent: false }, (_event, filename) => {
        if (filename && !CODEX_WATCHED_FILES.has(String(filename))) return;
        scheduleRefresh();
      });
      codexWatcher.on("error", () => {
        // Soft failure: Codex auth updates will still be re-read on demand.
      });
      watchers.push(codexWatcher);
    } catch {
      // Optional watcher.
    }
  }
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore.
        }
      }
    },
  };
}

export function ccswitchWatcherDir(): string | null {
  const dir = defaultCcswitchDir();
  return dir && fs.existsSync(dir) ? dir : null;
}

export function ccswitchConfigFile(): string | null {
  const dir = defaultCcswitchDir();
  if (!dir) return null;
  const db = path.join(dir, "cc-switch.db");
  if (fs.existsSync(db)) return db;
  const json = path.join(dir, "config.json");
  return fs.existsSync(json) ? json : null;
}
