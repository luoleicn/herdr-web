import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RawAgent } from '../herdr/types.js';
import type { QuotaGroup, UsageSnapshot } from '../../shared/types.js';
import { claudeGroups, record } from './parse.js';

const RECENT_SLOTS = 8;

// 每个工作站用户的临时运行目录。固定 256 个小文件，槽位冲突时核对完整摘要，绝不串用。
function slot(session: string, runtime: string) {
  const key = createHash('sha256').update(session).digest('hex');
  return { key, path: join(runtime, 'herdr-web-usage-' + key.slice(0, 2)) };
}

/**
 * 存额度的状态栏命令和读额度的进程要用同一个目录。远程机器上两边的环境变量常常不一样，
 * 也不一定有 /run/user，所以由助手的启动脚本用 HERDR_WEB_USAGE_DIR 给两边指定同一处。
 */
export function runtimeDir() {
  return process.env.HERDR_WEB_USAGE_DIR || process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid?.();
}

export async function saveClaudeUsage(input: unknown, runtime = runtimeDir()): Promise<QuotaGroup | undefined> {
  const { session_id, rate_limits } = record(input);
  const group = claudeGroups(rate_limits)[0];
  if (typeof session_id !== 'string' || !session_id || !group) return;
  const { key, path } = slot(session_id, runtime);
  // 只保留数值，不保存状态栏输入、对话 ID、模型名或路径。
  function numbers(value: unknown) {
    const { used_percentage, resets_at } = record(value);
    if (typeof used_percentage !== 'number') return;
    return { used_percentage, resets_at: typeof resets_at === 'number' ? resets_at : undefined };
  }
  const limits = record(rate_limits);
  const body = JSON.stringify({ key, five_hour: numbers(limits.five_hour), seven_day: numbers(limits.seven_day) });
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077)) return;
    await file.truncate();
    await file.writeFile(body);
    return group;
  } finally {
    await file.close();
  }
}

export async function readClaudeUsage(raw: RawAgent, runtime = runtimeDir()): Promise<UsageSnapshot | null> {
  const s = raw.agent_session;
  if (s?.agent !== 'claude' || !s.value) return null;
  const { key, path } = slot(s.kind === 'path' ? basename(s.value, '.jsonl') : s.value, runtime);
  return readSlot(path, key);
}

/** 这台电脑上最近存下的几份，不分对话。是不是同一个账号由调用方核对。 */
export async function readRecentClaudeUsage(runtime = runtimeDir()): Promise<UsageSnapshot[]> {
  const names = (await readdir(runtime)).filter((name) => /^herdr-web-usage-[0-9a-f]{2}$/.test(name));
  const files = await Promise.all(names.map(async (name) => {
    const path = join(runtime, name);
    return { path, at: (await stat(path).catch(() => null))?.mtimeMs ?? 0 };
  }));
  files.sort((a, b) => b.at - a.at);
  const found = await Promise.all(files.slice(0, RECENT_SLOTS).map(({ path }) => readSlot(path)));
  return found.filter((s) => s !== null);
}

async function readSlot(path: string, key?: string): Promise<UsageSnapshot | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024 || info.uid !== process.getuid?.() || (info.mode & 0o077)) return null;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1024));
    const data = record(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    if (key && data.key !== key) return null;
    return { groups: claudeGroups(data), updatedAt: Math.floor(info.mtimeMs) };
  } catch {
    return null;
  } finally {
    await file.close();
  }
}
