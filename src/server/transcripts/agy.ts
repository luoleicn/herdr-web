import { basename } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import type { ReadImages } from './images.js';

type Row = Record<string, unknown>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const USER_REQUEST = '<USER_REQUEST>';
const USER_REQUEST_END = '</USER_REQUEST>';
const RESULTS = new Set(['DONE', 'ERROR', 'RUNNING', 'CANCELLED', 'CANCELED']);
const INPUT_LIMIT = 4000;
const OUTPUT_LIMIT = 8000;

function asRow(value: unknown): Row | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}

function step(row: Row): number | null {
  const index = row.step_index;
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : null;
}

function prompt(row: Row): string {
  if (row.type !== 'USER_INPUT' || row.source !== 'USER_EXPLICIT' || typeof row.content !== 'string') return '';
  const text = row.content.trim();
  if (!text.startsWith(USER_REQUEST)) return text;
  const end = text.lastIndexOf(USER_REQUEST_END);
  if (end >= USER_REQUEST.length) return text.slice(USER_REQUEST.length, end).trim();
  return text.slice(USER_REQUEST.length).split(/<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>/, 1)[0]!.trim();
}

function isPlanner(row: Row): boolean {
  return row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE';
}

function isResult(row: Row): boolean {
  return row.source === 'MODEL' && typeof row.type === 'string' && row.type !== 'PLANNER_RESPONSE' &&
    typeof row.status === 'string' && RESULTS.has(row.status);
}

function toolId(index: number): string {
  return `agy-tool-${index}`;
}

function calls(row: Row): Array<{ id: string; name: string; args: unknown }> {
  const index = step(row);
  if (!isPlanner(row) || index === null || !Array.isArray(row.tool_calls)) return [];
  return row.tool_calls.flatMap((value, offset) => {
    const call = asRow(value);
    // AGY reserves the next trajectory step for each tool in the planner batch.
    const result = index + 1 + offset;
    return call && typeof call.name === 'string' && call.name && Number.isSafeInteger(result)
      ? [{ id: toolId(result), name: call.name, args: call.args }] : [];
  });
}

/** 一条记录里的说明、工具调用和工具结果，给「改动」页用。 */
export function agyToolEvents(value: unknown): {
  text: string;
  calls: Array<{ id: string; name: string; args: unknown }>;
  result: { id: string; status: string; content: string } | null;
} {
  const row = asRow(value);
  if (!row) return { text: '', calls: [], result: null };
  const index = step(row);
  return {
    text: isPlanner(row) && typeof row.content === 'string' ? row.content : '',
    calls: calls(row),
    result: index !== null && isResult(row) ? { id: toolId(index), status: row.status as string, content: typeof row.content === 'string' ? row.content : '' } : null,
  };
}

export function isAgyPromptRecord(value: unknown): boolean {
  const row = asRow(value);
  return Boolean(row && prompt(row));
}

export function agyToolRefs(value: unknown): { calls: string[]; results: string[] } {
  const row = asRow(value);
  if (!row) return { calls: [], results: [] };
  const index = step(row);
  return { calls: calls(row).map(({ id }) => id), results: index !== null && isResult(row) ? [toolId(index)] : [] };
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')}…` : text;
}

function toolInput(value: unknown): string {
  const args = asRow(value);
  if (!args) return '';
  const decoded = Object.fromEntries(Object.entries(args).map(([key, arg]) => {
    if (typeof arg === 'string') {
      try { return [key, JSON.parse(arg)]; } catch { /* A truncated or already decoded argument. */ }
    }
    return [key, arg];
  }));
  return truncate(JSON.stringify(decoded, null, 2), INPUT_LIMIT);
}

/** AGY 把参数再编码成一层 JSON，长的还会从中间截断。取出其中一项的第一行文字。 */
function argText(args: Row | null, key: string): string {
  const value = args?.[key];
  if (typeof value !== 'string') return '';
  let text = value;
  if (value.startsWith('"')) {
    text = value.slice(1);
    for (const encoded of [value, `${value}"`]) {
      try {
        const decoded: unknown = JSON.parse(encoded);
        if (typeof decoded === 'string') text = decoded;
        break;
      } catch { /* 截断在转义符中间时按原文显示 */ }
    }
  }
  return (text.slice(0, 8192).split('\n').find((line) => line.trim()) ?? '').trim();
}

/** 折叠行上的一句话：命令自带的说明最好懂，其次是命令、搜索词、文件名和动作。 */
export function agyToolSummary(name: string, value: unknown): string {
  const args = asRow(value);
  const detail = truncate(argText(args, 'toolSummary'), 100)
    || truncate(argText(args, 'CommandLine') || argText(args, 'query'), 60)
    || truncate(basename(argText(args, 'Path') || argText(args, 'path')), 60)
    || truncate(argText(args, 'Action'), 60);
  return detail ? `${name} · ${detail}` : name;
}

export function parseAgyRecords(records: unknown[], offsets?: number[], includeUnpairedResults = false, readImages?: ReadImages, summaryOnly = false): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ToolItem>();

  for (const [position, value] of records.entries()) {
    const row = asRow(value);
    if (!row) continue;
    const index = step(row);
    const id = `agy-step-${index ?? `at-${offsets?.[position] ?? position}`}`;
    const time = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
    const ts = Number.isFinite(time) ? time : null;
    const text = prompt(row);
    if (text) items.push({ kind: 'user', id, ts, text });

    if (isPlanner(row)) {
      const markdown = typeof row.content === 'string' ? row.content : '';
      const images = readImages?.(row, offsets?.[position]);
      if (markdown.trim() || images?.length) {
        items.push({ kind: 'assistant', id, ts, markdown, ...(images?.length ? { images } : {}) });
      }
      for (const call of calls(row)) {
        const name = truncate(call.name, 120);
        const tool: ToolItem = { kind: 'tool', id: call.id, ts, name, summary: agyToolSummary(name, call.args),
          status: 'pending', input: summaryOnly ? '' : toolInput(call.args), output: null };
        tools.set(tool.id, tool);
        items.push(tool);
      }
    } else if (index !== null && isResult(row)) {
      let tool = tools.get(toolId(index));
      if (!tool && includeUnpairedResults) {
        tool = { kind: 'tool', id: toolId(index), ts, name: 'tool', summary: '工具结果',
          status: 'unavailable', input: '', output: null, resultOnly: true };
        tools.set(tool.id, tool);
        items.push(tool);
      }
      if (tool) {
        const running = row.status === 'RUNNING';
        tool.status = running ? 'pending' : row.status === 'DONE' ? 'ok' : 'error';
        const output = typeof row.content === 'string' ? row.content : typeof row.error === 'string' ? row.error : '';
        tool.output = output ? truncate(output, OUTPUT_LIMIT) : null;
        const images = readImages?.(row, offsets?.[position]);
        if (images?.length) tool.images = images;
      }
    }
  }
  return items;
}
