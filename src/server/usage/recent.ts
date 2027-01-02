// 电脑上现成的额度：agent 干活时自己留下的，不用联网，几十毫秒就能读到。
import { realpath } from 'node:fs/promises';
import type { UsageSnapshot } from '../../shared/types.js';
import { insideDirectory, openTranscript, type OpenTranscript } from '../transcripts/file.js';
import { LOOKBACK_BYTES } from '../transcripts/records.js';
import { scanBackward } from '../transcripts/scan.js';
import { readRecentClaudeUsage } from './claude.js';
import type { UsageKind } from './cli.js';
import { codexLogGroups, record } from './parse.js';

const MAX_LOGS = 16;
const READ_LOGS = 2;

/** 一份 Codex 对话记录里最近一次写下的额度。 */
async function lastLimits({ file, size }: OpenTranscript): Promise<UsageSnapshot | null> {
  let found: UsageSnapshot | null = null;
  let checked = 0;
  await scanBackward(file, size, ({ records }) => {
    const added = records.length - checked;
    checked = records.length;
    for (let i = added - 1; i >= 0 && !found; i--) {
      const rec = record(records[i]!.value);
      const groups = codexLogGroups(record(rec.payload).rate_limits);
      const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      if (groups.length && Number.isSafeInteger(at)) found = { groups, updatedAt: at };
    }
    return found !== null;
  }, LOOKBACK_BYTES);
  return found;
}

/** 最近写过的两份 Codex 记录里的额度。读不了的跳过。 */
export async function readCodexLogs(paths: string[]): Promise<UsageSnapshot[]> {
  const opened = (await Promise.all(paths.slice(0, MAX_LOGS).map((path) => openTranscript(path).catch(() => null)))).filter((o) => o !== null);
  try {
    opened.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const found = await Promise.all(opened.slice(0, READ_LOGS).map((o) => lastLimits(o).catch(() => null)));
    return found.filter((s) => s !== null);
  } finally {
    await Promise.all(opened.map((o) => o.file.close()));
  }
}

export function recentUsage(codexSessions: string, liveTranscripts: () => Promise<{ running: Map<string, string> }>) {
  return async (kind: UsageKind): Promise<UsageSnapshot[]> => {
    if (kind === 'claude') return readRecentClaudeUsage();
    if (kind !== 'codex') return [];
    const [root, { running }] = await Promise.all([realpath(codexSessions), liveTranscripts()]);
    return readCodexLogs([...running.keys()].filter((path) => insideDirectory(root, path)));
  };
}
