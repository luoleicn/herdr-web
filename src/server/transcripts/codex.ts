// Codex 对话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）解析与会话定位。
import { opendir, lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './claude.js';
import { openTranscript, resolveTranscriptFile } from './file.js';
import type { ReadImages } from './images.js';
import { applyPatchDiffs, clipDiffs, INLINE_DIFF_CHARS } from './diffs.js';

type Obj = Record<string, unknown>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

// Codex 自己塞进对话的说明，不是用户写的（新版把 AGENTS.md 的内容作为一条用户消息，任务中途也会再塞）
const WRAPPER_PREFIXES = ['<environment_context>', '<user_instructions>', '<permissions', '# AGENTS.md instructions'];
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

// 中断标记，以及用户对 agent 中途提问的回答：都在原来那一轮里，不是新一轮的开头。
const NOT_TURN_START = ['<turn_aborted>', '<send_user_message_question_reply>'];

export function isCodexTurnStart(rec: unknown): boolean {
  const p = payloadOf(rec);
  const text = p === null ? null : userText(p);
  return text !== null && !NOT_TURN_START.some((tag) => text.trimStart().startsWith(tag));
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

const SCRIPT_CALL = /tools\.([A-Za-z_]\w*)\(/g;
const PATCH_FILE = /\*\*\* (?:Update|Add|Delete) File: ([^\n\\]+)/;

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

/** 还原 JS 字符串里的转义；模板字符串里的 `${…}` 原样保留。 */
function unescapeJs(raw: string): string {
  try {
    return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, c: string) => {
      if (c.startsWith('u{')) return String.fromCodePoint(parseInt(c.slice(2, -1), 16));
      if (c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
      return ESCAPES[c] ?? c;
    });
  } catch {
    return raw;
  }
}

/** 脚本里 `key: "…"` 的值；双引号、单引号和模板字符串都认（Codex 写命令多用模板字符串）。 */
function quoted(key: string, text: string): string | undefined {
  const m = new RegExp(`\\b${key}["']?\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)'|\`((?:[^\`\\\\]|\\\\.)*)\`)`).exec(text);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw === undefined ? undefined : unescapeJs(raw);
}

/**
 * Codex 把命令包在一段脚本里（`tools.exec_command({cmd:"…"})` 等），工具名总是 exec。
 * 取脚本里的第一个调用说明它在做什么，其余调用只计数；认不出时仍显示工具名。
 */
export function codexScriptSummary(name: string, input: string): string {
  const calls = [...input.matchAll(SCRIPT_CALL)];
  const first = calls[0];
  if (!first) return name;
  const inner = first[1]!;
  const body = input.slice(first.index + first[0].length, calls[1]?.index ?? input.length);
  let summary = inner;
  if (inner === 'exec_command') {
    const cmd = quoted('cmd', body);
    if (cmd !== undefined) summary = toolSummary(inner, { cmd });
  } else if (inner === 'apply_patch') {
    const file = PATCH_FILE.exec(body)?.[1]?.trim();
    if (file) summary = `${inner} · ${basename(file)}`;
  } else if (inner === 'view_image') {
    const path = quoted('path', body);
    if (path) summary = `${inner} · ${basename(path)}`;
  }
  return calls.length > 1 ? `${summary} +${calls.length - 1}` : summary;
}

const QUOTES = new Set(['`', '"', "'"]);

/** exec 脚本里每个 `tools.apply_patch(…)` 的补丁文本（参数是一个字符串字面量时）。 */
export function scriptPatches(script: string): string[] {
  const out: string[] = [];
  for (const call of script.matchAll(/tools\.apply_patch\(\s*/g)) {
    const start = call.index + call[0].length;
    const quote = script[start];
    if (!quote || !QUOTES.has(quote)) continue;
    for (let i = start + 1; i < script.length; i++) {
      if (script[i] === '\\') i++;
      else if (script[i] === quote) {
        out.push(unescapeJs(script.slice(start + 1, i)));
        break;
      }
    }
  }
  return out;
}

/** 补丁调用改的文件；只有补丁的脚本连原始输入也不用显示。 */
function patchDiff(name: string, input: string): { diff: ToolItem['diff']; onlyPatches: boolean } | null {
  const patches = name === 'apply_patch' ? [input] : name === 'exec' ? scriptPatches(input) : [];
  const diffs = patches.flatMap(applyPatchDiffs);
  if (!diffs.length) return null;
  const onlyPatches = name === 'apply_patch' || [...input.matchAll(SCRIPT_CALL)].every((m) => m[1] === 'apply_patch');
  return { diff: clipDiffs(diffs, INLINE_DIFF_CHARS), onlyPatches };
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

export function parseCodexRecords(records: unknown[], offsets?: number[], includeUnpairedResults = false, readImages?: ReadImages): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ToolItem>();
  const generated = new Map<string, Extract<ChatItem, { kind: 'assistant' }>>();

  records.forEach((rec, index) => {
    const event = isObj(rec) && rec.type === 'event_msg' && isObj(rec.payload) && rec.payload.type === 'image_generation_end';
    const p = event ? rec.payload as Obj : payloadOf(rec);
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
          const images = readImages?.(rec, offsets?.[index]);
          if (md.trim() || images?.length) items.push({ kind: 'assistant', id, ts, markdown: md, ...(images?.length ? { images } : {}) });
        }
        return;
      }
      case 'image_generation_call':
      case 'image_generation_end': {
        const images = readImages?.(rec, offsets?.[index]);
        if (!images?.length) return;
        const key = `image-generation-${typeof p.call_id === 'string' && p.call_id ? p.call_id : id}`;
        const existing = generated.get(key);
        if (existing) existing.images = images;
        else {
          const item = { kind: 'assistant' as const, id: key, ts, markdown: '', images };
          generated.set(key, item);
          items.push(item);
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
          summary: p.type === 'function_call' ? toolSummary(name, args) : codexScriptSummary(name, rawInput),
          status: 'pending',
          input: truncate(rawInput, INPUT_LIMIT),
          output: null,
        };
        const patch = patchDiff(name, p.type === 'function_call' && typeof args.input === 'string' ? args.input : rawInput);
        if (patch) {
          tool.diff = patch.diff;
          if (patch.onlyPatches) tool.input = '';
        }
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
          const images = readImages?.(rec, offsets?.[index]);
          if (images?.length) tool.images = images;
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

async function metadata(path: string, root: string): Promise<Obj | null> {
  try {
    const line = await firstLine(path, root);
    const rec = line ? JSON.parse(line) as unknown : null;
    return isObj(rec) && rec.type === 'session_meta' && isObj(rec.payload) ? rec.payload : null;
  } catch {
    return null;
  }
}

let stateWarned = false;

/** 测试用：允许再次打印"读不到 Codex 状态库"的警告。 */
export function resetCodexStateWarning(): void {
  stateWarned = false;
}

/** Codex 的线程状态库（state_<版本>.sqlite）；Codex 升级迁移后可能同时留着旧版本，取版本号最大的。 */
export async function codexStateDb(root: string): Promise<string | null> {
  const home = dirname(root);
  const names = await readdir(home).catch(() => [] as string[]);
  let best: { file: string; version: number } | null = null;
  for (const name of names) {
    const m = /^state_(\d+)\.sqlite$/.exec(name);
    if (m && (!best || Number(m[1]) > best.version)) best = { file: join(home, name), version: Number(m[1]) };
  }
  return best?.file ?? null;
}

const SQLITE_BUSY_TIMEOUT_MS = 40;

function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /database (?:table )?is locked|database is busy/i.test(msg);
}

/**
 * 在 Codex 状态库的只读快照里执行查询。库不存在或结构不对时返回 null（只警告一次），被写锁占着时返回 'busy'。
 * DatabaseSync 是同步调用，忙等时间保持极短。
 */
async function stateQuery<T>(root: string, query: (db: import('node:sqlite').DatabaseSync) => T): Promise<T | 'busy' | null> {
  const file = await codexStateDb(root);
  if (!file) return null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    let inTx = false;
    try {
      // PRAGMA busy_timeout 兼容 Node 22 全系列（构造参数 timeout 需 Node 22.16+）
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      db.exec('BEGIN');
      inTx = true;
      return query(db);
    } finally {
      if (inTx) {
        try { db.exec('ROLLBACK'); } catch { /* 读事务可能已自动结束 */ }
      }
      db.close();
    }
  } catch (err) {
    if (isSqliteBusy(err)) return 'busy';
    if (!stateWarned) {
      stateWarned = true;
      console.warn(`herdr-web: 读不到 Codex 状态库，无法确认 Codex 对话：${(err as Error).message}`);
    }
    return null;
  }
}

/** Codex 0.174 把标题里的线程 ID 显示为前 29 个字符加 "..."；至少要有前四组才算数。 */
const TITLE_THREAD_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-)([0-9a-f]{0,12})(\.\.\.|…)?$/i;
const TITLE_SPINNER = /^[\s●⠀-⣿]+/u;

function titleThreadId(part: string): string | null {
  const m = TITLE_THREAD_ID.exec(part.replace(TITLE_SPINNER, '').trim());
  if (!m || (!m[3] && m[2]!.length !== 12)) return null;
  return (m[1]! + m[2]!).toLowerCase();
}

/**
 * 终端标题里 thread-id 项显示的线程 ID（完整或截短的前缀）。标题各项以 " | " 分隔；
 * 只认单独成段的 ID，出现两个不同的 ID 时不采用。
 */
export function codexTitleThreadId(title: string | undefined): string | null {
  if (!title || title.length > 1024) return null;
  const ids = new Set(title.split(' | ').map(titleThreadId).filter((id): id is string => id !== null));
  return ids.size === 1 ? [...ids][0]! : null;
}

/** 去掉标题里的线程 ID 段：ID 只留在工作站，不发到手机。 */
export function stripCodexThreadId(title: string): string {
  return title.split(' | ').filter((part) => titleThreadId(part) === null).join(' | ');
}

export type CodexThreadMatch =
  | { status: 'found'; path: string; id: string }
  | { status: 'pending' }
  | { status: 'ambiguous' }
  | { status: 'busy' };

/**
 * 按标题里的线程 ID（或前缀）在状态库找线程：恰好一条、属于这个目录的用户线程，
 * 且 rollout_path 指向的文件头与之一致，才算找到。还没写入状态库时是 pending（还没有对话）。
 */
export async function findCodexThread(prefix: string, cwd: string, root: string): Promise<CodexThreadMatch> {
  const id = prefix.toLowerCase();
  const rows = await stateQuery(root, (db) =>
    db.prepare('SELECT id, cwd, rollout_path, thread_source FROM threads WHERE id >= ? AND id < ? LIMIT 2').all(id, `${id}~`));
  if (rows === 'busy') return { status: 'busy' };
  if (rows === null || rows.length > 1) return { status: 'ambiguous' };
  const [row] = rows;
  if (!row) return { status: 'pending' };
  if (typeof row.id !== 'string' || typeof row.rollout_path !== 'string' || row.cwd !== cwd || row.thread_source !== 'user') {
    return { status: 'ambiguous' };
  }
  const path = await resolveTranscriptFile(row.rollout_path, root);
  const meta = path && await metadata(path, root);
  return path && meta && meta.id === row.id && meta.cwd === cwd ? { status: 'found', path, id: row.id } : { status: 'ambiguous' };
}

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
      const p = payloadOf(rec);
      const text = p ? userText(p) : null;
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
