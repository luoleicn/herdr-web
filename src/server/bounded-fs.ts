import { opendir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';

export const READ_CONCURRENCY = 8;
export const PROJECT_ENTRIES = 1024;

/** 连隐藏文件与非目录条目一起计数。多看一项区分恰好读完与超限。 */
export async function directoryEntries(path: string, limit: number) {
  const entries: Dirent[] = [];
  for await (const entry of await opendir(path)) {
    if (entries.length >= limit) return { entries, truncated: true };
    entries.push(entry);
  }
  return { entries, truncated: false };
}

export async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}
