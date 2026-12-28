// 给远程机器准备 Node：在工作站上下载官方构建，对仓库里固定的摘要校验后缓存。
// 远程机器不需要联网，也不用用户自己装 Node。
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { NODE_RUNTIME, type RuntimePlatform } from './node-runtime.js';

export const DEFAULT_MIRROR = 'https://nodejs.org/dist';
/** 官方压缩包约 60 MB，留出余量。 */
const MAX_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** 下载到一半的文件留了这么久，说明那次下载早就没了。 */
const STALE_PART_MS = 60 * 60_000;

export function isRuntimePlatform(platform: string): platform is RuntimePlatform {
  return Object.hasOwn(NODE_RUNTIME.sha256, platform);
}

/** 官方压缩包里最外层的目录名，远程机器上也用它做目录名。 */
export function runtimeName(platform: string, version: string = NODE_RUNTIME.version): string {
  return `node-${version}-${platform}`;
}

export function runtimeCacheDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'herdr-web', 'node');
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export type Download = (url: string, dest: string) => Promise<void>;

export const httpDownload: Download = async (url, dest) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  let size = 0;
  await pipeline(
    Readable.fromWeb(res.body as ReadableStream<Uint8Array>),
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error('download too large');
        yield chunk;
      }
    },
    createWriteStream(dest, { mode: 0o600 }),
  );
};

export class RuntimeError extends Error {
  constructor(readonly code: 'download_failed' | 'checksum_mismatch', detail = '') {
    super(detail);
    this.name = 'RuntimeError';
  }
}

export interface RuntimeOptions {
  cacheDir?: string;
  /** 下载地址的前缀，目录结构同 nodejs.org/dist。摘要是固定的，换镜像不影响可信度。 */
  mirror?: string;
  download?: Download;
  onDownload?(url: string): void;
  /** 固定的版本和摘要；测试里换成自己的。 */
  pin?: { version: string; sha256: Record<string, string> };
}

/** 这个平台的官方压缩包在工作站上的位置：缓存里有校验过的就直接用，没有就下载。 */
export async function runtimeArchive(platform: RuntimePlatform, opts: RuntimeOptions = {}): Promise<string> {
  const dir = opts.cacheDir ?? runtimeCacheDir();
  const pin = opts.pin ?? NODE_RUNTIME;
  const name = `${runtimeName(platform, pin.version)}.tar.gz`;
  const file = join(dir, name);
  const expected = pin.sha256[platform];
  if (existsSync(file) && await sha256(file) === expected) return file;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 只留当前固定版本的包：换版本后旧的不再有用。别的进程正在下载的不动，很久以前剩下的半个文件清掉
  for (const old of readdirSync(dir)) {
    const path = join(dir, old);
    const abandoned = old.endsWith('.part') && Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) > STALE_PART_MS;
    if (!old.startsWith(`node-${pin.version}-`) || old === name || abandoned) rmSync(path, { recursive: true, force: true });
  }
  // 每次下载用自己的临时文件：两个安装同时进行时互不影响，谁先下完谁改名
  const part = `${file}.${randomBytes(6).toString('hex')}.part`;
  const mirror = (opts.mirror ?? process.env.HERDR_WEB_NODE_MIRROR ?? DEFAULT_MIRROR).replace(/\/+$/, '');
  const url = `${mirror}/${pin.version}/${name}`;
  opts.onDownload?.(url);
  try {
    await (opts.download ?? httpDownload)(url, part);
  } catch (err) {
    rmSync(part, { force: true });
    throw new RuntimeError('download_failed', (err as Error).message);
  }
  if (await sha256(part) !== expected) {
    rmSync(part, { force: true });
    throw new RuntimeError('checksum_mismatch');
  }
  renameSync(part, file);
  return file;
}
