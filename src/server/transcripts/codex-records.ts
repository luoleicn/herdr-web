// Codex 对话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl）解析与会话定位。
import { startsTurnText } from '../../shared/turn.js';
import { basename } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { toolSummary } from './claude.js';
import type { ReadImages } from './images.js';
import { applyPatchDiffs, clipDiffs, INLINE_DIFF_CHARS, MAX_INLINE_DIFF_FILES } from './diffs.js';

type Obj = Record<string, unknown>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

// Codex 自己塞进对话的说明，不是用户写的（新版把 AGENTS.md 的内容作为一条用户消息，任务中途也会再塞）
const WRAPPER_PREFIXES = [
  '<environment_context>', '<user_instructions>', '<permissions', '# AGENTS.md instructions',
  'Side conversation boundary.\n\nEverything before this boundary is inherited history',
];
const NAME_LIMIT = 120;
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

// 只在渲染时展开回答。轮次判定仍使用带标记的原文，追问不会开启新的一轮。
function displayAnswer(text: string): string | null {
  const tag = '<send_user_message_question_reply>';
  if (!text.trimStart().startsWith(tag)) return text;
  const raw = text.trim().slice(tag.length).replace(/<\/send_user_message_question_reply>$/, '').trim();
  if (!raw.startsWith('[')) return raw || null;
  try {
    const replies: unknown = JSON.parse(raw);
    if (!Array.isArray(replies)) return null;
    return replies.flatMap((item) => {
      if (!isObj(item) || typeof item.answer !== 'string') return [];
      return [typeof item.question === 'string' ? `↪ ${item.question}\n${item.answer}` : item.answer];
    }).join('\n\n') || null;
  } catch {
    return null;
  }
}

function questionMessage(rec: unknown): { id: string; markdown: string } | null {
  if (!isObj(rec) || rec.type !== 'event_msg' || !isObj(rec.payload) || rec.payload.type !== 'item_completed') return null;
  const item = rec.payload.item;
  if (!isObj(item) || item.type !== 'AgentMessage' || item.delivery !== 'async' ||
      !Array.isArray(item.questions) || !item.questions.length || typeof item.id !== 'string') return null;
  const markdown = texts(item.content) || item.questions.flatMap((question) => {
    if (!isObj(question) || typeof question.title !== 'string') return [];
    const options = Array.isArray(question.options) ? question.options.filter((v) => typeof v === 'string') : [];
    return [[question.title, ...options.map((opt) => '- ' + opt)].join('\n')];
  }).join('\n\n');
  return markdown ? { id: item.id, markdown } : null;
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

const SCRIPT_CALL_Y = /tools\.([A-Za-z_]\w*)\(/y;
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

/** 跳过从 start 开始的 JS 字符串/模板字面量，返回闭合引号位置（未闭合则返回 src.length）。 */
function readJsStringEnd(src: string, start: number): number {
  const quote = src[start]!;
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === quote) return i;
  }
  return src.length;
}

const JS_STRING = String.raw`"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|` + '`(?:[^`\\\\]|\\\\[\\s\\S])*`';
/** Codex 常把跑命令的代码存成函数，之后每次取出来调用：`eval(load("sh"))("npm test")`。 */
const STORED_CALL_Y = new RegExp(String.raw`eval\(\s*load\(\s*(?:${JS_STRING})\s*\)\s*\)\s*\(`, 'y');
/** 参数里用 + 接起来的一段：字符串，或另外存着的文字。 */
const STORED_TERM_Y = new RegExp(String.raw`\s*(?:load\(\s*(?:${JS_STRING})\s*\)|(${JS_STRING}))\s*(\+?)`, 'y');

/** 传给存着的函数的文字。另外存着的部分这一条记录里没有，写成「…」；认不出时为空。 */
function storedArg(src: string, start: number): string {
  let text = '';
  let known = false;
  for (let at = start; ;) {
    STORED_TERM_Y.lastIndex = at;
    const m = STORED_TERM_Y.exec(src);
    if (!m) break;
    if (m[1]) {
      const part = unescapeJs(m[1].slice(1, -1));
      known ||= part.trim().length > 0;
      text += part;
    } else text += '…';
    if (!m[2]) break;
    at = STORED_TERM_Y.lastIndex;
  }
  return known ? text : '';
}

interface ScriptCall {
  name: string;
  /** 调用的是存着的函数，不是 tools.xxx。 */
  stored?: true;
  index: number;
  argsStart: number;
}

/** 单遍扫描脚本里真正的 tools.xxx( 调用，跳过字符串字面量和注释里的文本。 */
function scanScriptCalls(src: string): ScriptCall[] {
  const calls: ScriptCall[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = readJsStringEnd(src, i);
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (ch === 't' && (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1]!))) {
      SCRIPT_CALL_Y.lastIndex = i;
      const m = SCRIPT_CALL_Y.exec(src);
      if (m) {
        calls.push({ name: m[1]!, index: i, argsStart: i + m[0].length });
        i += m[0].length - 1;
      }
    }
    if (ch === 'e' && (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1]!))) {
      STORED_CALL_Y.lastIndex = i;
      const m = STORED_CALL_Y.exec(src);
      if (m) {
        calls.push({ name: 'exec', stored: true, index: i, argsStart: i + m[0].length });
        i += m[0].length - 1;
      }
    }
  }
  return calls;
}

/** 脚本里 `key: "…"` 的值；双引号、单引号和模板字符串都认（Codex 写命令多用模板字符串）。 */
function quoted(key: string, text: string): string | undefined {
  const m = new RegExp(`\\b${key}["']?\\s*:\\s*(?:"((?:[^"\\\\]|\\\\[\\s\\S])*)"|'((?:[^'\\\\]|\\\\[\\s\\S])*)'|\`((?:[^\`\\\\]|\\\\[\\s\\S])*)\`)`).exec(text);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw === undefined ? undefined : unescapeJs(raw);
}

/**
 * Codex 把命令包在一段脚本里（`tools.exec_command({cmd:"…"})` 等），工具名总是 exec。
 * 取脚本里的第一个调用说明它在做什么，其余调用只计数；认不出时仍显示工具名。
 */
export function codexScriptSummary(name: string, input: string): string {
  const calls = scanScriptCalls(input);
  const first = calls[0];
  if (!first) return name;
  const inner = first.name;
  const body = input.slice(first.argsStart, calls[1]?.index ?? input.length);
  let summary = first.stored ? name : inner;
  if (first.stored) {
    const cmd = storedArg(input, first.argsStart);
    if (cmd) summary = toolSummary('exec', { cmd });
  } else if (inner === 'exec_command') {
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
  for (const call of scanScriptCalls(script)) {
    if (call.name !== 'apply_patch') continue;
    let start = call.argsStart;
    while (start < script.length && /\s/.test(script[start]!)) start++;
    const quote = script[start];
    if (!quote || !QUOTES.has(quote)) continue;
    const end = readJsStringEnd(script, start);
    if (end < script.length) out.push(unescapeJs(script.slice(start + 1, end)));
  }
  return out;
}

/** 补丁调用改的文件；只有补丁的脚本连原始输入也不用显示。 */
function patchDiff(name: string, input: string): { diff: ToolItem['diff']; onlyPatches: boolean } | null {
  const patches = name === 'apply_patch' ? [input] : name === 'exec' ? scriptPatches(input) : [];
  const diffs = patches.flatMap(applyPatchDiffs);
  if (!diffs.length) return null;
  const onlyPatches = name === 'apply_patch' || scanScriptCalls(input).every((c) => c.name === 'apply_patch');
  return { diff: clipDiffs(diffs, INLINE_DIFF_CHARS, MAX_INLINE_DIFF_FILES), onlyPatches };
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
  // 正式送达的追问与工具调用共用 ID，避免同时显示工具参数和题面。
  const questionIds = new Set<string>();
  records.forEach((rec, index) => {
    const question = questionMessage(rec);
    const event = isObj(rec) && rec.type === 'event_msg' && isObj(rec.payload) && rec.payload.type === 'image_generation_end';
    const p = event ? rec.payload as Obj : payloadOf(rec);
    if (!p && !question) return;
    const t = typeof (rec as Obj).timestamp === 'string' ? Date.parse((rec as Obj).timestamp as string) : NaN;
    const ts = Number.isFinite(t) ? t : null;
    if (question) {
      questionIds.add(question.id);
      items.push({ kind: 'assistant', ...question, ts, followUp: true });
      return;
    }
    if (!p) return;
    const id = typeof p.id === 'string' && p.id ? p.id : `line-${offsets?.[index] ?? index}`;

    switch (p.type) {
      case 'message': {
        if (p.role === 'user') {
          const raw = userText(p);
          const text = raw === null ? null : displayAnswer(raw);
          if (text !== null) items.push({ kind: 'user', id, ts, text, ...(raw !== text ? { midTurn: true } : {}) });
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
        const name = truncate(typeof p.name === 'string' ? p.name : 'tool', NAME_LIMIT);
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
  return questionIds.size ? items.filter((item) => item.kind !== 'tool' || !questionIds.has(item.id)) : items;
}
