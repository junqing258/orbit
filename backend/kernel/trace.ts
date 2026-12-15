/** Lossless, private trace of what the kernel sent to and received from a model. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { TranscriptItem } from "./types";

const HOLE = "<items>";

function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

function sha256(text: string | Buffer): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

export function markCachePoints(
  items: TranscriptItem[],
  points: number[] | undefined,
): TranscriptItem[] {
  if (!points || points.length === 0) return items;
  const out = [...items];
  for (const index of points) {
    const item = out[index];
    if (!item || !Array.isArray(item.content) || item.content.length === 0) continue;
    const content = [...item.content];
    const last = content[content.length - 1];
    if (last && typeof last === "object") {
      content[content.length - 1] = {
        ...(last as TranscriptItem),
        cache_control: { type: "ephemeral" },
      };
      out[index] = { ...item, content };
    }
  }
  return out;
}

export function traceDir(dataDir: string, sessionId: string): string {
  return path.join(dataDir, "traces", sessionId);
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems without Unix permissions.
  }
}

function appendPrivate(file: string, line: string): void {
  fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort.
  }
}

function readLines(file: string): Record<string, unknown>[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // A line cut by a crash mid-write is skipped.
    }
  }
  return out;
}

export class Trace {
  readonly dir: string;
  readonly blobPath: string;
  readonly requestPath: string;
  private readonly seen = new Set<string>();
  private n = 0;
  private last: string[] = [];
  private closed = false;

  constructor(dir: string) {
    this.dir = dir;
    ensurePrivateDir(dir);
    this.blobPath = path.join(dir, "blobs.jsonl");
    this.requestPath = path.join(dir, "requests.jsonl");
    if (fs.existsSync(this.blobPath)) {
      const raw = fs.readFileSync(this.blobPath, "utf8");
      for (const line of raw.split("\n")) {
        if (line.startsWith('{"h":"')) this.seen.add(line.slice(6, 70));
      }
    }
    for (const rec of readLines(this.requestPath)) {
      if (rec.kind === "request" && typeof rec.n === "number" && Array.isArray(rec.add)) {
        const keep = Number(rec.keep ?? 0);
        this.n = rec.n;
        this.last = [
          ...this.last.slice(0, keep),
          ...(rec.add as unknown[]).map(String),
        ];
      }
    }
  }

  close(): void {
    this.closed = true;
  }

  private put(value: unknown): string {
    const text = compactJson(value);
    const hash = sha256(text);
    if (!this.seen.has(hash) && !this.closed) {
      appendPrivate(this.blobPath, `{"h":"${hash}","v":${text}}`);
      this.seen.add(hash);
    }
    return hash;
  }

  request(
    body: Record<string, unknown>,
    key: string,
    turn: number,
    cachePoints?: number[],
  ): number {
    if (this.closed) return -1;
    const itemList = Array.isArray(body[key]) ? (body[key] as unknown[]) : [];
    const hashes = itemList.map((item) => this.put(item));
    let keep = 0;
    const minLength = Math.min(hashes.length, this.last.length);
    while (keep < minLength && hashes[keep] === this.last[keep]) keep += 1;
    const sent =
      cachePoints && cachePoints.length > 0
        ? { ...body, [key]: markCachePoints(itemList as TranscriptItem[], cachePoints) }
        : body;
    const raw = Buffer.from(compactJson(sent), "utf8");
    this.n += 1;
    const frame: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) frame[k] = k === key ? HOLE : v;
    appendPrivate(
      this.requestPath,
      compactJson({
        n: this.n,
        kind: "request",
        ts: Date.now() / 1000,
        turn,
        frame: this.put(frame),
        key,
        keep,
        add: hashes.slice(keep),
        items: hashes.length,
        sha: sha256(raw),
        bytes: raw.length,
        ...(cachePoints && cachePoints.length > 0 ? { cache_points: cachePoints } : {}),
      }),
    );
    this.last = hashes;
    return this.n;
  }

  response(n: number, ok: boolean, fields: Record<string, unknown>): void {
    if (this.closed || n < 0) return;
    const record: Record<string, unknown> = {
      n,
      kind: "response",
      ts: Date.now() / 1000,
      ok,
      ...fields,
    };
    if (Array.isArray(record.output)) {
      record.output = (record.output as unknown[]).map((item) => this.put(item));
    }
    appendPrivate(this.requestPath, compactJson(record));
  }

  note(n: number | null, kind: string, fields: Record<string, unknown>): void {
    if (this.closed) return;
    appendPrivate(
      this.requestPath,
      compactJson({ n, kind, ts: Date.now() / 1000, ...fields }),
    );
  }

  edit(turn: number, when: string, oldItems: unknown[], newItems: unknown[]): void {
    if (this.closed) return;
    const before = oldItems.map((item) => this.put(item));
    const after = newItems.map((item) => this.put(item));
    const inBefore = new Set(before);
    const inAfter = new Set(after);
    appendPrivate(
      this.requestPath,
      compactJson({
        kind: "edit",
        ts: Date.now() / 1000,
        turn,
        when,
        removed: before.filter((h) => !inAfter.has(h)),
        added: after.filter((h) => !inBefore.has(h)),
        after,
      }),
    );
  }
}

export class TraceReader {
  private readonly blobs = new Map<string, unknown>();
  readonly requests = new Map<number, Record<string, unknown>>();
  readonly responses = new Map<number, Record<string, unknown>[]>();

  constructor(dir: string) {
    for (const rec of readLines(path.join(dir, "blobs.jsonl"))) {
      if (typeof rec.h === "string") this.blobs.set(rec.h, rec.v);
    }
    let last: string[] = [];
    for (const rec of readLines(path.join(dir, "requests.jsonl"))) {
      if (rec.kind === "request" && typeof rec.n === "number") {
        const keep = Number(rec.keep ?? 0);
        const add = Array.isArray(rec.add) ? (rec.add as unknown[]).map(String) : [];
        last = [...last.slice(0, keep), ...add];
        rec.list = last;
        this.requests.set(rec.n, rec);
      } else if (rec.kind === "response" && typeof rec.n === "number") {
        const list = this.responses.get(rec.n) ?? [];
        list.push(rec);
        this.responses.set(rec.n, list);
      }
    }
  }

  body(n: number): Record<string, unknown> {
    const rec = this.requests.get(n);
    if (!rec) throw new Error(`trace request ${n} missing`);
    const frame = {
      ...((this.blobs.get(String(rec.frame)) as Record<string, unknown>) ?? {}),
    };
    const key = String(rec.key);
    const list = ((rec.list as string[]) ?? []).map((h) => this.blobs.get(h));
    frame[key] = markCachePoints(
      list as TranscriptItem[],
      Array.isArray(rec.cache_points) ? (rec.cache_points as number[]) : undefined,
    );
    return frame;
  }

  check(n: number): boolean {
    const rec = this.requests.get(n);
    if (!rec) return false;
    return sha256(Buffer.from(JSON.stringify(this.body(n)), "utf8")) === rec.sha;
  }
}
