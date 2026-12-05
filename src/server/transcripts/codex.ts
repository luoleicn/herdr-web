// Codex 对话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）解析与会话定位。
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './claude.js';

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

export function parseCodexRecords(records: unknown[], offsets?: number[]): ChatItem[] {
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
        const tool = typeof p.call_id === 'string' ? tools.get(p.call_id) : undefined;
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
async function firstLine(path: string): Promise<string | null> {
  const fh = await open(path, 'r');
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

/**
 * 为一个 codex pane 找对话记录：根会话（thread_source = user）、cwd 相同、
 * 在进程启动之后修改过，取最新的一个。同目录有多个 codex pane 时无法区分。
 */
export async function findCodexRollout(
  q: { cwd: string; processStartMs: number; codexPanesInCwd: number; now?: number },
  sessionsDir: string,
): Promise<CodexLocate> {
  if (q.codexPanesInCwd > 1) return { status: 'ambiguous' };
  let best: { path: string; mtime: number } | null = null;
  for (const dir of dayDirs(sessionsDir, q.processStartMs, q.now ?? Date.now())) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const path = join(dir, name);
      try {
        const st = await stat(path);
        if (st.mtimeMs < q.processStartMs) continue;
        const line = await firstLine(path);
        if (!line) continue;
        const meta = JSON.parse(line) as Obj;
        const payload = isObj(meta.payload) ? meta.payload : {};
        if (meta.type !== 'session_meta' || payload.thread_source !== 'user' || payload.cwd !== q.cwd) continue;
        if (!best || st.mtimeMs > best.mtime) best = { path, mtime: st.mtimeMs };
      } catch {
        continue;
      }
    }
  }
  return best ? { status: 'found', path: best.path } : { status: 'none' };
}
