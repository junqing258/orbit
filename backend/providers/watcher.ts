import fs from "node:fs";
import path from "node:path";

import { defaultCcswitchDir, loadCcswitchFromDir, type CcSwitchLoadResult } from "./ccswitch";

export interface CcswitchWatcher {
  close(): void;
}

/** Watches `~/.cc-switch` for configuration changes with a 300ms debounce. */
export function spawnCcswitchWatcher(
  onRefresh: (loaded: CcSwitchLoadResult) => void,
): CcswitchWatcher | null {
  const dir = defaultCcswitchDir();
  if (!dir || !fs.existsSync(dir)) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(dir, { persistent: false }, () => {
      if (closed) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const result = loadCcswitchFromDir(dir);
        if (result.status.lastError === null) {
          onRefresh(result);
        }
      }, 300);
    });
    watcher.on("error", () => {
      // Soft failure: the explicit refresh command still works.
    });
  } catch {
    return null;
  }
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      watcher?.close();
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
