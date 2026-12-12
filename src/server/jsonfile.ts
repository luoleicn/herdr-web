import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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

const DAMAGED = Symbol('damaged');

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

// 用于请求链上的异步写入。调用方按目标文件串行化，失败时清掉临时文件。
export async function writeJsonAtomicAsync(file: string, data: unknown): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = join(dir, '.' + randomBytes(6).toString('hex') + '.tmp');
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** 文件存在但内容读不懂：拒绝读写，绝不拿空值覆盖它。 */
export class DamagedFileError extends Error {
  constructor(file: string) {
    super(`${basename(file)} 内容损坏，没有做任何改动；请从备份恢复，或删掉它后重新绑定设备`);
    this.name = 'DamagedFileError';
  }
}

/**
 * 带文件元数据校验的内存 JSON 缓存：
 * CLI 原子替换（ino 改变）或修改文件时立即重读；未改动时仅做 statSync，省去重复读盘与 JSON 解析。
 */
export class CachedJson<T> {
  private stamp: FileStamp | null = null;
  private cached: T;

  /**
   * valid 给出时为严格模式：内容损坏或形状不对就抛 DamagedFileError（用于丢了就找不回的数据，如已绑定的设备）；
   * 否则当作空值（用于可以重建的数据，如登录会话）。
   */
  constructor(private readonly file: string, private readonly fallback: T, private readonly valid?: (v: unknown) => v is T) {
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      parsed = DAMAGED;
    }
    if (parsed === DAMAGED || (this.valid && !this.valid(parsed))) {
      this.stamp = null;
      this.cached = this.fallback;
      if (this.valid) throw new DamagedFileError(this.file);
      return this.fallback;
    }
    this.cached = parsed as T;
    this.stamp = current;
    return this.cached;
  }

  write(data: T): void {
    writeJsonAtomic(this.file, data);
    this.cached = data;
    this.stamp = fileStamp(this.file);
  }
}
