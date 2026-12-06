import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

interface FileStamp {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

function fileStamp(file: string): FileStamp | null {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size };
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** 原子写入：同目录临时文件 + rename；文件 0600，目录 0700。 */
export function writeJsonAtomic(file: string, data: unknown): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * 带文件元数据校验的内存 JSON 缓存：
 * CLI 原子替换（ino 改变）或修改文件时立即重读；未改动时仅做 statSync，省去重复读盘与 JSON 解析。
 */
export class CachedJson<T> {
  private stamp: FileStamp | null = null;
  private cached: T;

  constructor(private readonly file: string, private readonly fallback: T) {
    this.cached = fallback;
  }

  read(): T {
    const current = fileStamp(this.file);
    if (!current) {
      this.stamp = null;
      this.cached = this.fallback;
      return this.fallback;
    }
    if (this.stamp && sameStamp(this.stamp, current)) return this.cached;
    try {
      this.cached = JSON.parse(readFileSync(this.file, 'utf8')) as T;
      this.stamp = current;
      return this.cached;
    } catch {
      this.stamp = null;
      this.cached = this.fallback;
      return this.fallback;
    }
  }

  write(data: T): void {
    writeJsonAtomic(this.file, data);
    this.cached = data;
    this.stamp = fileStamp(this.file);
  }
}
