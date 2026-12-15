import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { AppState } from "../state";

/** Remove kernel session/trace directories after a session was deleted in SQLite. */
export async function cleanupDeletedSession(
  state: AppState,
  sessionId: string,
): Promise<void> {
  const dataDir = state.db.dataDir;
  if (!dataDir) return;
  for (const target of [
    path.join(dataDir, "sessions", sessionId),
    path.join(dataDir, "traces", sessionId),
  ]) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (error) {
      console.warn(`failed to remove deleted session data ${target}: ${String(error)}`);
    }
  }
}

export const removeSessionDirectory = cleanupDeletedSession;


/** Startup reconciliation: retry tombstones and settle pending fork operations. */
export function reconcileSessionOperations(state: AppState): void {
  const dataDir = state.db.dataDir;
  if (!dataDir) return;
  const sessionsRoot = path.join(dataDir, "sessions");
  const pendingRoot = path.join(sessionsRoot, ".pending");
  const operations = state.db.listSessionOperations("pending");
  const pendingForkIds = new Set<string>();
  for (const operation of operations) {
    try {
      if (operation.kind === "delete" && operation.sessionId) {
        removeDir(path.join(sessionsRoot, operation.sessionId));
        removeDir(path.join(dataDir, "traces", operation.sessionId));
        state.db.deleteSessionOperation(operation.opId);
        continue;
      }
      if (operation.kind === "fork" && operation.sessionId) {
        pendingForkIds.add(operation.sessionId);
        const target = path.join(sessionsRoot, operation.sessionId);
        const session = state.db.getSession(operation.sessionId);
        if (session) {
          state.db.deleteSessionOperation(operation.opId);
          removeDir(path.join(pendingRoot, operation.sessionId));
          continue;
        }
        if (fs.existsSync(target)) {
          let valid = false;
          try {
            const manifestPath = path.join(target, "manifest.json");
            const transcriptPath = path.join(target, "transcript.json");
            if (fs.existsSync(manifestPath) && fs.existsSync(transcriptPath)) {
              const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
                transcriptSha?: string;
              };
              const digest = crypto
                .createHash("sha256")
                .update(fs.readFileSync(transcriptPath))
                .digest("hex");
              valid = manifest.transcriptSha === digest;
            }
          } catch {
            valid = false;
          }
          if (!valid) {
            removeDir(target);
          }
        }
        removeDir(path.join(pendingRoot, operation.sessionId));
        state.db.deleteSessionOperation(operation.opId);
      }
    } catch (error) {
      console.warn(`session operation reconcile failed for ${operation.opId}: ${String(error)}`);
    }
  }
  // Remove orphan temp directories not tracked by any pending operation.
  try {
    if (fs.existsSync(pendingRoot)) {
      for (const entry of fs.readdirSync(pendingRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && !pendingForkIds.has(entry.name)) {
          removeDir(path.join(pendingRoot, entry.name));
        }
      }
    }
  } catch {
    // Best effort.
  }
  // Clean up child processes that were owned by a previous crashed kernel.
  try {
    if (fs.existsSync(sessionsRoot)) {
      for (const sessionEntry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!sessionEntry.isDirectory() || sessionEntry.name === ".pending") continue;
        const recordDir = path.join(
          sessionsRoot,
          sessionEntry.name,
          ".state",
          "children",
        );
        if (!fs.existsSync(recordDir)) continue;
        for (const recordEntry of fs.readdirSync(recordDir)) {
          const recordPath = path.join(recordDir, recordEntry);
          try {
            const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as {
              pid?: number;
              psStart?: string | null;
              command?: string;
            };
            const pid = Number(record.pid ?? 0);
            if (
              Number.isInteger(pid) &&
              pid > 1 &&
              pid !== process.pid &&
              record.psStart
            ) {
              const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
                encoding: "utf8",
                timeout: 1_000,
              });
              if (
                result.status === 0 &&
                result.stdout.trim() === String(record.psStart).trim()
              ) {
                try {
                  process.kill(-pid, "SIGKILL");
                } catch {
                  try {
                    process.kill(pid, "SIGKILL");
                  } catch {
                    // Already gone.
                  }
                }
              }
            }
          } catch {
            // Corrupt record: ignore.
          }
          removeDir(recordPath);
        }
      }
    }
  } catch {
    // Best effort.
  }
  // Remove session directories that have no DB row and no pending operation.
  try {
    if (fs.existsSync(sessionsRoot)) {
      for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === ".pending") continue;
        if (pendingForkIds.has(entry.name)) continue;
        if (!state.db.getSession(entry.name)) {
          removeDir(path.join(sessionsRoot, entry.name));
          removeDir(path.join(dataDir, "traces", entry.name));
        }
      }
    }
  } catch {
    // Best effort.
  }
}

function removeDir(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    console.warn(`failed to remove ${target}: ${String(error)}`);
  }
}
