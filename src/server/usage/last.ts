// 上次查到的额度。查一次要几秒，网关重启或远程助手退出后也要能马上显示，所以存一份：
// 每种工具一个小文件，和状态栏快照放在同一个只有本人可读的目录，只含百分比、重置时间和模型名称。
import { constants } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageSnapshot } from '../../shared/types.js';
import { runtimeDir } from './claude.js';
import type { UsageKind } from './cli.js';
import { record } from './parse.js';
import { readTaskResult } from './user-task.js';

const MAX_BYTES = 8 * 1024;

export interface UsageStore {
  load(kind: UsageKind): Promise<UsageSnapshot | null>;
  save(kind: UsageKind, snapshot: UsageSnapshot): Promise<void>;
}

export function usageStore(runtime = runtimeDir()): UsageStore {
  const path = (kind: UsageKind) => join(runtime, 'herdr-web-usage-last-' + kind);
  return {
    async load(kind) {
      const file = await open(path(kind), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
      if (!file) return null;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_BYTES || info.uid !== process.getuid?.() || (info.mode & 0o077)) return null;
        const text = await file.readFile('utf8');
        const { updatedAt } = record(JSON.parse(text));
        if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt)) return null;
        return { groups: readTaskResult(text, kind), updatedAt };
      } catch {
        return null;
      } finally {
        await file.close();
      }
    },
    async save(kind, { groups, updatedAt }) {
      const body = JSON.stringify({ kind, groups, updatedAt });
      if (Buffer.byteLength(body) > MAX_BYTES) return;
      const next = path(kind) + '.new';
      const file = await open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(body); } finally { await file.close(); }
      await rename(next, path(kind));
    },
  };
}
