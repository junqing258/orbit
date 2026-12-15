/**
 * Session directory storage for the built-in kernel:
 *   transcript.json        private provider-native context
 *   config.json            session runtime snapshot
 *   .state/meta.json       counters + generation manifest + turn boundaries
 *   .state/transcript.last_good.json
 *   .state/generations/    immutable, checksummed transcript generations
 *   log/journal.jsonl      structured audit log
 *   log/outputs/           full tool outputs and compaction archives
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  ProviderFormat,
  SessionConfigSnapshot,
  SessionMeta,
  TranscriptItem,
} from "./types";
import { TranscriptConflictError } from "./errors";

export const NO_RESULT =
  "[harness] this tool call has no result: the agent process stopped before it returned";
export const KERNEL_VERSION = "0.1.0";

function sha256(raw: Buffer | string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function writeAtomic(target: string, content: string | Buffer, mode = 0o600): Buffer {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, raw, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Best effort.
  }
  fs.renameSync(tmp, target);
  return raw;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function defaultMeta(sessionId: string): SessionMeta {
  return {
    turn: 0,
    model_calls: 0,
    input_tokens: 0,
    cached_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cost_usd: 0,
    cost_known: true,
    last_context_tokens: 0,
    tool_calls: 0,
    bash_calls: 0,
    transcript_edits: 0,
    transcript_sha: "",
    generation: 1,
    generations: {},
    turnBoundaries: {},
    compaction_usage: null,
    status: "idle",
    t0: Date.now(),
    session_id: sessionId,
    version: KERNEL_VERSION,
  };
}

export function defaultSessionConfig(
  overrides: Partial<SessionConfigSnapshot> = {},
): SessionConfigSnapshot {
  return {
    providerFormat: "openai-responses",
    model: null,
    reasoningEffort: null,
    cwd: process.cwd(),
    approvalPolicy: "on-request",
    sandboxMode: "workspace-write",
    writableRoots: [],
    developerInstructions: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

export interface LoadedTranscript {
  items: TranscriptItem[];
  meta: SessionMeta;
  config: SessionConfigSnapshot;
}

export interface ForkSource {
  items: TranscriptItem[];
  meta: SessionMeta;
  format?: import("./types").ProviderFormat;
}

export class TranscriptStore {
  readonly root: string;
  readonly transcriptPath: string;
  readonly configPath: string;
  readonly stateDir: string;
  readonly metaPath: string;
  readonly lastGoodPath: string;
  readonly generationsDir: string;
  readonly logDir: string;
  readonly outputDir: string;
  readonly journalPath: string;
  private transcriptSha = "";
  private savedLength = 0;

  constructor(root: string, readonly sessionId: string) {
    this.root = root;
    this.transcriptPath = path.join(root, "transcript.json");
    this.configPath = path.join(root, "config.json");
    this.stateDir = path.join(root, ".state");
    this.metaPath = path.join(this.stateDir, "meta.json");
    this.lastGoodPath = path.join(this.stateDir, "transcript.last_good.json");
    this.generationsDir = path.join(this.stateDir, "generations");
    this.logDir = path.join(root, "log");
    this.outputDir = path.join(this.logDir, "outputs");
    this.journalPath = path.join(this.logDir, "journal.jsonl");
  }

  ensureDirs(): void {
    for (const dir of [this.root, this.stateDir, this.logDir, this.outputDir, this.generationsDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  exists(): boolean {
    return fs.existsSync(this.transcriptPath) || fs.existsSync(this.metaPath);
  }

  readMeta(): SessionMeta {
    const meta = readJson<SessionMeta>(this.metaPath);
    if (!meta || typeof meta !== "object") return defaultMeta(this.sessionId);
    const base = defaultMeta(this.sessionId);
    return {
      ...base,
      ...meta,
      generations: { ...base.generations, ...(meta.generations ?? {}) },
      turnBoundaries: { ...base.turnBoundaries, ...(meta.turnBoundaries ?? {}) },
    };
  }

  saveMeta(meta: SessionMeta): void {
    this.ensureDirs();
    meta.elapsed_s = Math.round((Date.now() - Number(meta.t0 || Date.now())) / 100) / 10;
    writeAtomic(this.metaPath, `${JSON.stringify(meta, null, 1)}\n`);
  }

  readConfig(): SessionConfigSnapshot | null {
    const config = readJson<SessionConfigSnapshot>(this.configPath);
    if (!config || typeof config !== "object") return null;
    return { ...defaultSessionConfig(), ...config };
  }

  saveConfig(config: SessionConfigSnapshot): void {
    this.ensureDirs();
    writeAtomic(this.configPath, `${JSON.stringify(config, null, 1)}\n`);
  }

  load(): LoadedTranscript {
    this.ensureDirs();
    const config = this.readConfig() ?? defaultSessionConfig();
    const meta = this.readMeta();
    let items: TranscriptItem[] = [];
    if (fs.existsSync(this.transcriptPath)) {
      const raw = fs.readFileSync(this.transcriptPath);
      try {
        const data = JSON.parse(raw.toString("utf8")) as { items?: unknown } | unknown[];
        const parsed = Array.isArray(data)
          ? data
          : data && typeof data === "object" && Array.isArray(data.items)
            ? data.items
            : null;
        if (!parsed || !parsed.every((item) => item && typeof item === "object")) {
          throw new Error("invalid transcript shape");
        }
        items = parsed as TranscriptItem[];
        this.transcriptSha = sha256(raw);
        this.savedLength = items.length;
        meta.transcript_sha = this.transcriptSha;
      } catch {
        const good = readJson<{ items?: TranscriptItem[] }>(this.lastGoodPath);
        if (good && Array.isArray(good.items)) {
          items = good.items;
          const rawGood = Buffer.from(`${JSON.stringify({ items }, null, 1)}\n`, "utf8");
          this.transcriptSha = "";
          this.savedLength = 0;
          writeAtomic(this.transcriptPath, rawGood);
          this.transcriptSha = sha256(rawGood);
          this.savedLength = items.length;
          meta.transcript_sha = this.transcriptSha;
        } else {
          items = [];
          this.transcriptSha = "";
          this.savedLength = 0;
          meta.transcript_sha = "";
        }
      }
    } else {
      // No transcript yet: start clean.
      const raw = writeAtomic(this.transcriptPath, `${JSON.stringify({ items: [] }, null, 1)}\n`);
      this.transcriptSha = sha256(raw);
      this.savedLength = 0;
      meta.transcript_sha = this.transcriptSha;
    }
    if (!meta.session_id) meta.session_id = this.sessionId;
    return { items, meta, config };
  }

  /** Verify the on-disk transcript still matches what this kernel last wrote. */
  private verifyNoExternalModification(): void {
    if (!fs.existsSync(this.transcriptPath)) {
      if (this.transcriptSha && this.savedLength > 0) {
        throw new TranscriptConflictError(
          `会话 ${this.sessionId} 的 transcript.json 被外部删除，已停止提交以避免覆盖`,
        );
      }
      return;
    }
    const current = sha256(fs.readFileSync(this.transcriptPath));
    if (this.transcriptSha && current !== this.transcriptSha) {
      throw new TranscriptConflictError(
        `会话 ${this.sessionId} 的 transcript.json 在校验后被外部修改，已停止提交`,
      );
    }
  }

  verifyUnchanged(): void {
    this.verifyNoExternalModification();
  }

  /**
   * Persist the transcript atomically. Throws TranscriptConflictError when the file
   * changed externally (SHA mismatch) instead of silently overwriting it.
   */
  save(
    items: TranscriptItem[],
    meta: SessionMeta,
    options: { good?: boolean; force?: boolean } = {},
  ): void {
    this.ensureDirs();
    if (!options.force) this.verifyNoExternalModification();
    const raw = writeAtomic(
      this.transcriptPath,
      `${JSON.stringify({ items }, null, 1)}\n`,
    );
    this.transcriptSha = sha256(raw);
    this.savedLength = items.length;
    meta.transcript_sha = this.transcriptSha;
    if (options.good !== false) {
      writeAtomic(this.lastGoodPath, raw);
    } else {
      // Still keep a last_good copy if none exists yet.
      if (!fs.existsSync(this.lastGoodPath)) writeAtomic(this.lastGoodPath, raw);
    }
    this.saveMeta(meta);
  }

  /** Load the last API-accepted transcript snapshot, if present. */
  loadLastGood(): TranscriptItem[] | null {
    const data = readJson<{ items?: unknown }>(this.lastGoodPath);
    if (!data || !Array.isArray(data.items)) return null;
    return data.items as TranscriptItem[];
  }

  restoreLastGood(meta: SessionMeta): TranscriptItem[] | null {
    const items = this.loadLastGood();
    if (!items) return null;
    this.save(items, meta, { good: true, force: true });
    return items;
  }

  /**
   * Persist the current transcript as an immutable generation archive and advance the
   * generation counter. Turn boundaries describe the generation they were recorded in.
   */
  archiveGeneration(
    meta: SessionMeta,
    items: TranscriptItem[],
    reason: string,
    format?: import("./types").ProviderFormat,
  ): number {
    this.ensureDirs();
    const currentGeneration = meta.generation;
    const key = String(currentGeneration);
    const relative = path.join(".state", "generations", `${key}.json`);
    const file = path.join(this.root, relative);
    const raw = writeAtomic(file, `${JSON.stringify({ items }, null, 1)}\n`);
    const digest = sha256(raw);
    meta.generations[key] = {
      file: relative,
      sha: digest,
      createdAt: Date.now(),
      reason,
      items: items.length,
      ...(format ? { format } : {}),
    };
    meta.generation = currentGeneration + 1;
    return meta.generation;
  }

  recordTurnBoundary(
    meta: SessionMeta,
    taskId: string,
    endIndex: number,
  ): void {
    meta.turnBoundaries[taskId] = {
      generation: meta.generation,
      endIndex,
      taskId,
      completedAt: Date.now(),
    };
  }

  writeOutput(name: string, content: string | Buffer): string {
    this.ensureDirs();
    const target = path.join(this.outputDir, name);
    writeAtomic(target, content);
    return target;
  }

  journal(kind: string, fields: Record<string, unknown>): void {
    try {
      this.ensureDirs();
      const record = { ts: Date.now() / 1000, kind, ...fields };
      fs.appendFileSync(this.journalPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // Journal failures must not break a turn.
    }
  }

  /**
   * Reconstruct the transcript for a turn boundary. Old generations come from their
   * immutable, checksummed archive; a missing or corrupted archive fails explicitly.
   */
  static readForkSource(store: TranscriptStore, turnId: string): ForkSource {
    const meta = store.readMeta();
    const boundary = meta.turnBoundaries[turnId];
    if (!boundary) {
      throw new Error(
        `此会话的轮次 ${turnId} 没有记录可用的分支边界，无法创建分支`,
      );
    }
    let items: TranscriptItem[];
    let format: import("./types").ProviderFormat | undefined;
    if (boundary.generation === meta.generation) {
      const loaded = store.load();
      items = loaded.items;
      format = loaded.config.providerFormat;
    } else {
      const manifest = meta.generations[String(boundary.generation)];
      if (!manifest) {
        throw new Error(
          `分支所需的上下文归档（generation ${boundary.generation}）缺失，无法创建分支`,
        );
      }
      const file = path.join(store.root, manifest.file);
      let raw: Buffer;
      try {
        raw = fs.readFileSync(file);
      } catch {
        throw new Error(
          `分支所需的上下文归档（generation ${boundary.generation}）缺失，无法创建分支`,
        );
      }
      if (sha256(raw) !== manifest.sha) {
        throw new Error(
          `分支所需的上下文归档（generation ${boundary.generation}）校验失败，无法创建分支`,
        );
      }
      const parsed = JSON.parse(raw.toString("utf8")) as { items?: TranscriptItem[] };
      if (!Array.isArray(parsed.items)) {
        throw new Error(
          `分支所需的上下文归档（generation ${boundary.generation}）格式无效，无法创建分支`,
        );
      }
      items = parsed.items;
      const manifestFormat = manifest.format;
      if (
        manifestFormat === "openai-responses" ||
        manifestFormat === "openai-chat" ||
        manifestFormat === "anthropic"
      ) {
        format = manifestFormat;
      } else {
        format = store.readConfig()?.providerFormat;
      }
    }
    if (boundary.endIndex < 0 || boundary.endIndex > items.length) {
      throw new Error(
        `分支边界（${boundary.endIndex}）超出可用的上下文长度 ${items.length}`,
      );
    }
    return { items: items.slice(0, boundary.endIndex), meta, format };
  }
}

/** Copy a session directory's transcript/config/meta into a new directory for forks. */
export function writeForkedSession(
  targetStore: TranscriptStore,
  source: ForkSource,
  providerFormat: ProviderFormat,
  extraMeta: Record<string, unknown> = {},
): void {
  targetStore.ensureDirs();
  const meta: SessionMeta = {
    ...defaultMeta(targetStore.sessionId),
    generation: 1,
    generations: {},
    turnBoundaries: { ...source.meta.turnBoundaries },
    transcript_sha: "",
    ...extraMeta,
  };
  // Copy only boundaries contained in this transcript slice; the new transcript is generation 1.
  for (const [taskId, boundary] of Object.entries(meta.turnBoundaries)) {
    if (boundary.endIndex > source.items.length) {
      delete meta.turnBoundaries[taskId];
    } else {
      meta.turnBoundaries[taskId] = { ...boundary, generation: 1 };
    }
  }
  const config = defaultSessionConfig({ providerFormat });
  targetStore.saveConfig(config);
  targetStore.save(source.items, meta, { good: true, force: true });
  targetStore.journal("fork_created", { sourceSession: source.meta.session_id });
}
