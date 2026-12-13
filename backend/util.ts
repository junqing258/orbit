import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function now(): number {
  return Date.now();
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Masks common API keys and Bearer tokens so secrets never reach logs or UI errors. */
export function redactSecrets(input: string): string {
  const patterns = [
    "sk-",
    "Bearer ",
    "api_key=",
    "OPENAI_API_KEY=",
    "bot_token=",
    "context_token=",
    "ilink_bot_token=",
    '"bot_token":"',
    '"context_token":"',
    '"bot_token": "',
    '"context_token": "',
  ];
  let output = "";
  let rest = input;
  while (rest.length > 0) {
    let best: { index: number; pattern: string } | null = null;
    for (const pattern of patterns) {
      const index = rest.indexOf(pattern);
      if (index < 0) continue;
      if (!best || index < best.index) best = { index, pattern };
    }
    if (!best) {
      output += rest;
      break;
    }
    const prefixEnd = best.index + best.pattern.length;
    const tail = rest.slice(prefixEnd);
    const tokenLength = tail.search(/[ \t\r\n"'(),;}]/);
    const length = tokenLength === -1 ? tail.length : tokenLength;
    if (length === 0) {
      output += rest;
      break;
    }
    output += rest.slice(0, prefixEnd) + "***";
    rest = rest.slice(prefixEnd + length);
  }
  return output;
}

/** Number of Unicode code points, matching Rust's `chars().count()`. */
export function charCount(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

export function takeChars(value: string, limit: number): string {
  let out = "";
  let count = 0;
  for (const ch of value) {
    if (count >= limit) break;
    out += ch;
    count += 1;
  }
  return out;
}

export function truncateChars(value: string, limit: number): string {
  if (charCount(value) <= limit) return value;
  return `${takeChars(value, limit)}…`;
}

/** Rust `split_whitespace().collect::<Vec<_>>().join(" ")`. */
export function collapseWhitespace(value: string): string {
  return value.split(/\s+/u).filter((part) => part.length > 0).join(" ");
}

export function localDataDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support");
  }
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA ?? os.homedir();
  }
  return process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
}

export function defaultOrbitDataDir(): string {
  return path.join(localDataDir(), "Orbit");
}

export function defaultDbPath(): string {
  return path.join(defaultOrbitDataDir(), "orbit.db");
}

export function homeDir(): string {
  return os.homedir();
}

export function tempDir(): string {
  return os.tmpdir();
}

let tempCounter = 0;
export function uniqueTempPath(prefix: string, suffix: string): string {
  tempCounter += 1;
  return path.join(tempDir(), `${prefix}-${process.pid}-${Date.now()}-${tempCounter}${suffix}`);
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export function pathExistsSync(target: string): boolean {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
}

export async function isFile(target: string): Promise<boolean> {
  try {
    return (await fsp.stat(target)).isFile();
  } catch {
    return false;
  }
}

export function isFileSync(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export async function writeFile0600(
  target: string,
  content: string,
): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, content, { mode: 0o600 });
  try {
    await fsp.chmod(target, 0o600);
  } catch {
    // Best-effort on file systems without Unix permissions.
  }
}

/** Serial async mutex. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async lock(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => gate);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }
}

/** Per-key serial mutex, mirroring the old per-session send locks. */
export class KeyedMutex {
  private readonly entries = new Map<string, { mutex: Mutex; users: number }>();

  async acquire(key: string): Promise<() => void> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { mutex: new Mutex(), users: 0 };
      this.entries.set(key, entry);
    }
    entry.users += 1;
    const release = await entry.mutex.lock();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      entry!.users -= 1;
      if (entry!.users === 0) {
        this.entries.delete(key);
      }
    };
  }
}

/** Async iterable queue used to turn event callbacks into `for await` streams. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
    } else {
      this.values.push(value);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.values.length > 0) {
          return Promise.resolve({ value: this.values.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined as never, done: true });
      },
    };
  }
}

/** Iterates one async event stream with a timeout helper. */
export async function nextWithTimeout<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
): Promise<IteratorResult<T> | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([iterator.next(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Structured clone of JSON-safe values. */
export function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

/** Restricts a number to the given inclusive range. */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Safe JSON parse that yields `undefined` instead of throwing. */
export function parseJson<T = unknown>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}
