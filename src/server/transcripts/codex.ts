// Codex 对话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）解析与会话定位。
import { opendir, lstat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './claude.js';
import { openTranscript, resolveTranscriptFile } from './file.js';

type Obj = Record<string, unknown>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const WRAPPER_PREFIXES = ['<environment_context>', '<user_instructions>', '<permissions'];
const INPUT_LIMIT = 4000;
const OUTPUT_LIMIT = 8000;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function texts(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is Obj => isObj(b) && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
}

function payloadOf(rec: unknown): Obj | null {
  if (!isObj(rec) || rec.type !== 'response_item' || !isObj(rec.payload)) return null;
  return rec.payload;
}

function userText(p: Obj): string | null {
  if (p.type !== 'message' || p.role !== 'user') return null;
  const t = texts(p.content);
  if (!t.trim()) return null;
  const head = t.trimStart();
  return WRAPPER_PREFIXES.some((w) => head.startsWith(w)) ? null : t;
}

export function isCodexPromptRecord(rec: unknown): boolean {
  const p = payloadOf(rec);
  return p !== null && userText(p) !== null;
}

export function codexToolRefs(rec: unknown): { calls: string[]; results: string[] } {
  const p = payloadOf(rec);
  if (typeof p?.call_id !== 'string') return { calls: [], results: [] };
  switch (p.type) {
    case 'function_call':
    case 'custom_tool_call':
      return { calls: [p.call_id], results: [] };
    case 'function_call_output':
    case 'custom_tool_call_output':
      return { calls: [], results: [p.call_id] };
    default:
      return { calls: [], results: [] };
  }
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

export function parseCodexRecords(records: unknown[], offsets?: number[], includeUnpairedResults = false): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ToolItem>();

  records.forEach((rec, index) => {
    const p = payloadOf(rec);
    if (!p) return;
    const t = typeof (rec as Obj).timestamp === 'string' ? Date.parse((rec as Obj).timestamp as string) : NaN;
    const ts = Number.isFinite(t) ? t : null;
    const id = typeof p.id === 'string' && p.id ? p.id : `line-${offsets?.[index] ?? index}`;

    switch (p.type) {
      case 'message': {
        if (p.role === 'user') {
          const text = userText(p);
          if (text !== null) items.push({ kind: 'user', id, ts, text });
        } else if (p.role === 'assistant') {
          const md = texts(p.content);
          if (md.trim()) items.push({ kind: 'assistant', id, ts, markdown: md });
        }
        return;
      }
      case 'function_call':
      case 'custom_tool_call': {
        const callId = typeof p.call_id === 'string' ? p.call_id : id;
        const name = typeof p.name === 'string' ? p.name : 'tool';
        const args = p.type === 'function_call' ? parseArgs(p.arguments) : {};
        const rawInput =
          p.type === 'function_call' ? JSON.stringify(args, null, 2) : typeof p.input === 'string' ? p.input : '';
        const tool: ToolItem = {
          kind: 'tool',
          id: callId,
          ts,
          name,
          summary: toolSummary(name, args),
          status: 'pending',
          input: truncate(rawInput, INPUT_LIMIT),
          output: null,
        };
        tools.set(callId, tool);
        items.push(tool);
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        if (typeof p.call_id !== 'string') return;
        let tool = tools.get(p.call_id);
        if (!tool && includeUnpairedResults) {
          tool = {
            kind: 'tool', id: p.call_id, ts, name: 'tool', summary: '工具结果',
            status: 'unavailable', input: '', output: null, resultOnly: true,
          };
          tools.set(tool.id, tool);
          items.push(tool);
        }
        if (tool) {
          tool.status = 'ok';
          tool.output = truncate(texts(p.output), OUTPUT_LIMIT);
        }
        return;
      }
      default:
        return;
    }
  });
  return items;
}

/** 读取文件第一行（session_meta 可能很长，最多读 1 MiB）。 */
async function firstLine(path: string, root: string): Promise<string | null> {
  const { file: fh } = await openTranscript({ path, root });
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const parts: Buffer[] = [];
    let total = 0;
    let pos = 0;
    while (total < 1024 * 1024) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead === 0) break;
      const slice = chunk.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        parts.push(Buffer.from(slice.subarray(0, nl)));
        return Buffer.concat(parts).toString('utf8');
      }
      parts.push(Buffer.from(slice));
      total += bytesRead;
      pos += bytesRead;
    }
    return parts.length ? Buffer.concat(parts).toString('utf8') : null;
  } finally {
    await fh.close();
  }
}

function dayDirs(root: string, fromMs: number, toMs: number): string[] {
  const p = (n: number) => String(n).padStart(2, '0');
  const dirs: string[] = [];
  const d = new Date(fromMs);
  d.setHours(0, 0, 0, 0);
  for (let i = 0; d.getTime() <= toMs && i < 400; i++) {
    dirs.push(join(root, String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate())));
    d.setDate(d.getDate() + 1);
  }
  return dirs;
}

export type CodexLocate = { status: 'found'; path: string } | { status: 'ambiguous' } | { status: 'none' };

/** The standard Codex terminal title contains the thread name followed by the project. */
export function codexThreadName(title: string | undefined, cwd: string): string | null {
  if (!title || title.length > 512) return null;
  const suffix = ' | ' + basename(cwd);
  const clean = title.trim().replace(/^[\s●\u2800-\u28ff]+/u, '')
    .replace(/^\[ [!.] \] Action Required \| /, '');
  if (!clean.endsWith(suffix)) return null;
  const name = clean.slice(0, -suffix.length).trim();
  return name || null;
}

const DAY_MS = 86_400_000;
const SEARCH_DAYS = 32;
const SEARCH_ENTRIES = 2048;
const MAX_HEADERS = 64;

class SearchLimitError extends Error {}

async function* rolloutFiles(dirs: string[], suffix = '.jsonl') {
  let entries = 0;
  for (const day of dirs) {
    const dir = await opendir(day).catch(() => null);
    if (!dir) continue;
    for await (const entry of dir) {
      if (++entries > SEARCH_ENTRIES) throw new SearchLimitError();
      if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) yield join(day, entry.name);
    }
  }
}

async function metadata(path: string, root: string): Promise<Obj | null> {
  try {
    const line = await firstLine(path, root);
    const rec = line ? JSON.parse(line) as unknown : null;
    return isObj(rec) && rec.type === 'session_meta' && isObj(rec.payload) ? rec.payload : null;
  } catch {
    return null;
  }
}

export async function findCodexNative(id: string, root: string, now = Date.now()): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  const uuid7 = /^([a-f\d]{8})-([a-f\d]{4})-7[a-f\d]{3}-[a-f\d]{4}-[a-f\d]{12}$/i.exec(id);
  const date = uuid7 ? Number.parseInt(uuid7[1]! + uuid7[2]!, 16) : null;
  const dirs = date === null ? dayDirs(root, now - (SEARCH_DAYS - 1) * DAY_MS, now).reverse() : dayDirs(root, date - DAY_MS, date + DAY_MS);
  try {
    for await (const path of rolloutFiles(dirs, `-${id}.jsonl`)) {
      const canonical = await resolveTranscriptFile(path, root);
      if (canonical && (await metadata(canonical, root))?.id === id) return canonical;
    }
  } catch (err) {
    if (!(err instanceof SearchLimitError)) throw err;
  }
  return null;
}

/** Match a complete title within the active threads of this cwd. Read metadata only. */
export async function findCodexByTitle(name: string, cwd: string, root: string): Promise<CodexLocate> {
  if (name.endsWith('...') || name.endsWith('…')) return { status: 'ambiguous' };
  let candidates: Record<string, unknown>[];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dirname(root), 'state_5.sqlite'), { readOnly: true });
    try {
      // Restrict both queries to an indexed cwd range in the same read snapshot.
      db.exec('BEGIN');
      const scope = 'FROM threads INDEXED BY idx_threads_archived_cwd_recency_at_ms WHERE archived = 0 AND cwd = ?';
      if (db.prepare(`SELECT 1 ${scope} LIMIT 1 OFFSET 1024`).get(cwd)) return { status: 'ambiguous' };
      candidates = db.prepare(`SELECT id, rollout_path ${scope} AND name = ? AND thread_source = 'user' LIMIT 2`).all(cwd, name);
    } finally {
      db.close();
    }
  } catch {
    // Older Codex / Node installations can still use the existing unique-rollout lookup.
    return { status: 'none' };
  }
  const [row] = candidates;
  if (candidates.length !== 1 || typeof row?.rollout_path !== 'string' || typeof row.id !== 'string') return { status: 'ambiguous' };
  const path = await resolveTranscriptFile(row.rollout_path, root);
  const meta = path && await metadata(path, root);
  return path && meta && meta.id === row.id && meta.cwd === cwd && meta.thread_source === 'user'
    ? { status: 'found', path } : { status: 'ambiguous' };
}

/** Without a native identity, accept only a unique conversation created by this process window. */
export async function findCodexRollout(
  q: { cwd: string; processStartMs: number; codexPanesInCwd: number; now?: number },
  sessionsDir: string,
): Promise<CodexLocate> {
  if (q.codexPanesInCwd > 1) return { status: 'ambiguous' };
  const now = q.now ?? Date.now();
  if (now - q.processStartMs >= SEARCH_DAYS * DAY_MS) return { status: 'ambiguous' };
  let candidate: string | null = null;
  let headers = 0;
  try {
    for await (const path of rolloutFiles(dayDirs(sessionsDir, q.processStartMs, now))) {
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.mtimeMs < q.processStartMs) continue;
      const canonical = await resolveTranscriptFile(path, sessionsDir);
      if (!canonical) continue;
      if (++headers > MAX_HEADERS) return { status: 'ambiguous' };
      const meta = await metadata(canonical, sessionsDir);
      if (meta?.thread_source !== 'user' || meta.cwd !== q.cwd || typeof meta.timestamp !== 'string') continue;
      const created = Date.parse(meta.timestamp);
      if (!Number.isFinite(created) || created < q.processStartMs || created > now) continue;
      if (candidate !== null) return { status: 'ambiguous' };
      candidate = canonical;
    }
  } catch (err) {
    if (err instanceof SearchLimitError) return { status: 'ambiguous' };
    throw err;
  }
  return candidate ? { status: 'found', path: candidate } : { status: 'none' };
}
