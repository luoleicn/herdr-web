import { openTranscript, resolveTranscriptFile } from './file.js';
import { metadata, stateQuery } from './codex-threads.js';
import { codexPromptText } from './codex-records.js';

const SCREEN_MIN_CHARS = 12;
const SCREEN_MESSAGES = 3;
const SCREEN_CANDIDATES = 20;
const SCREEN_TAIL_BYTES = 512 * 1024;
const SCREEN_MEMO_MS = 30_000;
const SCREEN_MEMO_MAX = 32;

const compact = (text: string) => text.replace(/\s+/g, '');

/**
 * 屏幕上已发出的用户消息（去掉空白）。Codex 用 "› " 开头显示用户消息，续行缩进两格；
 * 最后一段是输入框（可能是没发的草稿），不算。粘贴内容的占位和太短的消息不用来比对。
 */
export function codexScreenPrompts(text: string): string[] {
  const blocks: string[] = [];
  let current: string | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('› ')) {
      if (current !== null) blocks.push(current);
      current = line.slice(2);
    } else if (current !== null && line.startsWith('  ') && line.trim()) {
      current += line;
    } else {
      if (current !== null) blocks.push(current);
      current = null;
    }
  }
  if (current !== null) blocks.push(current);
  blocks.pop();
  return blocks
    .filter((b) => !/^\s*\[Pasted Content/i.test(b))
    .map(compact)
    .filter((b) => b.length >= SCREEN_MIN_CHARS);
}

/** 对话文件末尾一段里的用户消息（去掉空白），只读 SCREEN_TAIL_BYTES。 */
async function tailUserMessages(path: string, root: string): Promise<string[]> {
  const { file, size } = await openTranscript({ path, root });
  try {
    const start = Math.max(0, size - SCREEN_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buf, 0, buf.length, start);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const out: string[] = [];
    for (const line of lines) {
      if (!line.includes('"user')) continue;
      let rec: unknown;
      try { rec = JSON.parse(line); } catch { continue; }
      const text = codexPromptText(rec);
      if (text) out.push(compact(text));
    }
    return out;
  } finally {
    await file.close();
  }
}

export type CodexScreenMatch = { status: 'found'; path: string; id: string } | { status: 'none' } | { status: 'busy' };

const screenMemo = new Map<string, { at: number; result: CodexScreenMatch }>();

/**
 * 没有线程 ID 的旧窗格：拿屏幕上最近几条已发出的消息，到这个目录最近活跃的用户线程里找。
 * 只有一个线程包含全部这些消息时才算找到；分叉出来、内容相同的两个线程不认。
 */
export async function matchCodexScreen(text: string, cwd: string, root: string, now = Date.now()): Promise<CodexScreenMatch> {
  const prompts = codexScreenPrompts(text).slice(-SCREEN_MESSAGES);
  if (prompts.length < 2) return { status: 'none' };
  const key = JSON.stringify([root, cwd, prompts]);
  const memo = screenMemo.get(key);
  if (memo && now - memo.at < SCREEN_MEMO_MS) return memo.result;
  const rows = await stateQuery(root, (db) => db.prepare(
    "SELECT id, cwd, rollout_path FROM threads WHERE cwd = ? AND archived = 0 AND thread_source = 'user' ORDER BY recency_at_ms DESC LIMIT ?",
  ).all(cwd, SCREEN_CANDIDATES));
  if (rows === 'busy') return { status: 'busy' };
  let result: CodexScreenMatch = { status: 'none' };
  for (const row of rows ?? []) {
    if (typeof row.id !== 'string' || typeof row.rollout_path !== 'string') continue;
    const path = await resolveTranscriptFile(row.rollout_path, root);
    const meta = path ? await metadata(path, root) : null;
    if (!path || meta?.id !== row.id || meta.cwd !== cwd) continue;
    const messages = (await tailUserMessages(path, root).catch(() => [])).join('\u0000');
    if (!prompts.every((p) => messages.includes(p.slice(0, 40)))) continue;
    if (result.status === 'found') {
      result = { status: 'none' };
      break;
    }
    result = { status: 'found', path, id: row.id };
  }
  if (screenMemo.size >= SCREEN_MEMO_MAX) screenMemo.delete(screenMemo.keys().next().value!);
  screenMemo.set(key, { at: now, result });
  return result;
}
