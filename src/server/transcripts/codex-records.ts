// Codex 对话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）解析与会话定位。
import { startsTurnText } from '../../shared/turn.js';
import { basename } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './claude.js';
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

export function codexPromptText(rec: unknown): string | null {
  const p = payloadOf(rec);
  return p ? userText(p) : null;
}

export function isCodexPromptRecord(rec: unknown): boolean {
  return codexPromptText(rec) !== null;
}

// 中断标记，以及用户对 agent 中途提问的回答：都在原来那一轮里，不是新一轮的开头。
export function isCodexTurnStart(rec: unknown): boolean {
  const text = codexPromptText(rec);
  return text !== null && startsTurnText(text);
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

export function parseCodexRecords(records: unknown[], offsets?: number[], includeUnpairedResults = false, readImages?: ReadImages, summaryOnly = false): ChatItem[] {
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
          p.type === 'function_call' ? (summaryOnly ? '' : JSON.stringify(args, null, 2)) : typeof p.input === 'string' ? p.input : '';
        const tool: ToolItem = {
          kind: 'tool',
          id: callId,
          ts,
          name,
          summary: p.type === 'function_call' ? toolSummary(name, args) : codexScriptSummary(name, rawInput),
          status: 'pending',
          input: summaryOnly ? '' : truncate(rawInput, INPUT_LIMIT),
          output: null,
        };
        const patch = summaryOnly ? null : patchDiff(name, p.type === 'function_call' && typeof args.input === 'string' ? args.input : rawInput);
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
