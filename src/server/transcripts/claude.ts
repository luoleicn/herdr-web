// Claude Code 对话记录（~/.claude/projects/*/<session>.jsonl）解析。
import { startsTurnText } from '../../shared/turn.js';
import { directoryEntries, PROJECT_ENTRIES } from '../bounded-fs.js';
import { basename, join } from 'node:path';
import type { ChatItem } from '../../shared/types.js';
import { resolveTranscriptFile } from './file.js';
import type { ReadImages } from './images.js';
import { claudeFileDiff, clipDiffs, INLINE_DIFF_CHARS } from './diffs.js';

type Obj = Record<string, unknown>;
type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

const WRAPPER_PREFIXES = ['<command-', '<local-command-', '<system-reminder>', '<bash-', '<task-notification>', '<agent-message>'];
const NAME_LIMIT = 120;
const INPUT_LIMIT = 4000;
const OUTPUT_LIMIT = 8000;
/** 进度小结通常一两句话；这个上限只防意外写进来的长篇内容。 */
const NOTE_LIMIT = 4000;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function isClaudeWrapper(text: string): boolean {
  const t = text.trimStart();
  return WRAPPER_PREFIXES.some((p) => t.startsWith(p));
}

/** Claude 运行中途吸收的人类补充指令（日志里只写 attachment/queued_command，不补写 type: "user"）。 */
export function extractClaudeMidTurnPrompt(rec: unknown): string | null {
  if (!isObj(rec) || rec.type !== 'attachment' || rec.isSidechain === true) return null;
  const att = rec.attachment;
  if (!isObj(att) || att.type !== 'queued_command' || att.commandMode !== 'prompt') return null;
  if (typeof att.prompt !== 'string' || !att.prompt.trim()) return null;
  const origin = isObj(att.origin) ? att.origin : null;
  const human = att.humanTurn === true
    || origin?.kind === 'human'
    || (att.origin === undefined && !isClaudeWrapper(att.prompt));
  return human && !isClaudeWrapper(att.prompt) ? att.prompt : null;
}

function firstLine(s: string): string {
  return (s.slice(0, 8192).split('\n').find((l) => l.trim().length > 0) ?? '').trim();
}

/** 工具调用的一行摘要，Claude 和 Codex 共用。 */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  let detail = '';
  switch (name) {
    case 'Bash':
    case 'exec':
    case 'exec_command':
    case 'shell': {
      // agent 附的说明比命令原文好懂；命令点开这一行能看到
      const cmd = pick('command') || pick('cmd');
      detail = truncate(firstLine(pick('description')), 100) || truncate(firstLine(cmd), 60);
      break;
    }
    case 'Agent':
    case 'Task':
      detail = truncate(firstLine(pick('description')), 100);
      break;
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      detail = pick('file_path') ? basename(pick('file_path')) : '';
      break;
    case 'Grep':
    case 'Glob':
      detail = truncate(firstLine(pick('pattern')), 60);
      break;
    case 'WebFetch':
      try {
        detail = new URL(pick('url')).hostname;
      } catch {
        detail = '';
      }
      break;
  }
  return detail ? `${name} · ${detail}` : name;
}

function ts(rec: Obj): number | null {
  const t = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  return Number.isFinite(t) ? t : null;
}

function relevant(rec: unknown): rec is Obj {
  if (!isObj(rec)) return false;
  if (rec.type !== 'user' && rec.type !== 'assistant') return false;
  if (rec.isMeta === true || rec.isSidechain === true) return false;
  return isObj(rec.message);
}

function userTexts(content: unknown): string[] {
  if (typeof content === 'string') return isClaudeWrapper(content) ? [] : [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((b): b is Obj => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .filter((t) => !isClaudeWrapper(t));
}

/** 用户真正输入的 prompt 记录（分页以此为界）。 */
export function isClaudePromptRecord(rec: unknown): boolean {
  // 自动压缩后的摘要也是一条 user 记录，但不是用户发的，这一轮还在继续
  if (!relevant(rec) || rec.type !== 'user' || rec.isCompactSummary === true) return false;
  const content = (rec.message as Obj).content;
  if (Array.isArray(content) && content.some((b) => isObj(b) && b.type === 'tool_result')) return false;
  return userTexts(content).some((t) => t.trim().length > 0);
}

/** 一轮的开头：用户的提问，不含中断后 Claude Code 补的“已中断”标记（被中断的那一轮还算原来的提问）。 */
export function isClaudeTurnStart(rec: unknown): boolean {
  if (!isClaudePromptRecord(rec)) return false;
  return userTexts(((rec as Obj).message as Obj).content).some(startsTurnText);
}

export function claudeToolRefs(rec: unknown): { calls: string[]; results: string[] } {
  const calls: string[] = [];
  const results: string[] = [];
  if (!relevant(rec)) return { calls, results };
  const content = (rec.message as Obj).content;
  if (!Array.isArray(content)) return { calls, results };
  for (const b of content) {
    if (!isObj(b)) continue;
    if (rec.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string') calls.push(b.id);
    if (rec.type === 'user' && b.type === 'tool_result' && typeof b.tool_use_id === 'string') results.push(b.tool_use_id);
  }
  return { calls, results };
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is Obj => isObj(b) && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');
  }
  return '';
}

export function parseClaudeRecords(records: unknown[], offsets?: number[], includeUnpairedResults = false, readImages?: ReadImages, summaryOnly = false): ChatItem[] {
  const items: ChatItem[] = [];
  const tools = new Map<string, ToolItem>();

  for (const [index, rec] of records.entries()) {
    const midTurnPrompt = extractClaudeMidTurnPrompt(rec);
    if (midTurnPrompt !== null) {
      const obj = rec as Obj;
      const uuid = typeof obj.uuid === 'string' && obj.uuid ? obj.uuid : `line-${offsets?.[index] ?? index}`;
      items.push({ kind: 'user', id: uuid, ts: ts(obj), text: midTurnPrompt, midTurn: true });
      continue;
    }
    if (!relevant(rec)) continue;
    const uuid = typeof rec.uuid === 'string' && rec.uuid ? rec.uuid : `line-${offsets?.[index] ?? index}`;
    const when = ts(rec);
    const content = (rec.message as Obj).content;

    if (rec.type === 'user') {
      if (rec.isCompactSummary === true) {
        const text = typeof content === 'string' ? content : resultText(content);
        if (text.trim()) items.push({ kind: 'compact', id: uuid, ts: when, text });
        continue;
      }
      if (typeof content === 'string') {
        if (!isClaudeWrapper(content) && content.trim()) items.push({ kind: 'user', id: uuid, ts: when, text: content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      // toolUseResult 属于整条记录；一条记录回答几个调用时分不清是谁的，就不用它
      const single = content.filter((b) => isObj(b) && b.type === 'tool_result').length === 1;
      content.forEach((b, idx) => {
        if (!isObj(b)) return;
        if (summaryOnly && b.type === 'tool_result') return;
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          let tool = tools.get(b.tool_use_id);
          if (!tool && includeUnpairedResults) {
            tool = {
              kind: 'tool', id: b.tool_use_id, ts: when, name: 'tool', summary: '工具结果',
              status: 'unavailable', input: '', output: null, resultOnly: true,
            };
            tools.set(tool.id, tool);
            items.push(tool);
          }
          if (tool) {
            tool.status = b.is_error === true ? 'error' : 'ok';
            tool.output = truncate(resultText(b.content), OUTPUT_LIMIT);
            const images = readImages?.(rec, offsets?.[index], idx);
            if (images?.length) tool.images = images;
            const diff = single ? claudeFileDiff(rec.toolUseResult) : null;
            if (diff) {
              tool.diff = clipDiffs([diff], INLINE_DIFF_CHARS);
              tool.input = '';
            }
          }
        } else if (b.type === 'text' && typeof b.text === 'string' && !isClaudeWrapper(b.text) && b.text.trim()) {
          items.push({ kind: 'user', id: `${uuid}#${idx}`, ts: when, text: b.text });
        }
      });
      continue;
    }

    if (!Array.isArray(content)) continue;
    content.forEach((b, idx) => {
      if (!isObj(b)) return;
      if (b.type === 'tool_use' && typeof b.id === 'string') {
        const name = truncate(typeof b.name === 'string' ? b.name : 'tool', NAME_LIMIT);
        const input = isObj(b.input) ? b.input : {};
        const tool: ToolItem = {
          kind: 'tool',
          id: b.id,
          ts: when,
          name,
          summary: toolSummary(name, input),
          status: 'pending',
          input: summaryOnly ? '' : truncate(JSON.stringify(input, null, 2), INPUT_LIMIT),
          output: null,
        };
        tools.set(b.id, tool);
        items.push(tool);
      } else if (b.type === 'thinking') {
        // Claude Code 把干活途中给用户看的进度小结记成 thinking。没有文字的只是占位，跳过
        const text = typeof b.thinking === 'string' ? b.thinking.trim() : '';
        if (text && !summaryOnly) items.push({ kind: 'note', id: `${uuid}#${idx}`, ts: when, text: truncate(text, NOTE_LIMIT) });
      } else if (b.type === 'text' || b.type === 'image') {
        const markdown = typeof b.text === 'string' ? b.text : '';
        const images = readImages?.(rec, offsets?.[index], idx);
        if (markdown.trim() || images?.length) {
          items.push({ kind: 'assistant', id: `${uuid}#${idx}`, ts: when, markdown, ...(images?.length ? { images } : {}) });
        }
      }
    });
  }
  return items;
}

/** Claude 会话 ID 的合法形式（也是对话记录的文件名）。 */
export const CLAUDE_SESSION_ID = /^[A-Za-z0-9_-]+$/;

/** 在 projectsDir/*\/<sessionId>.jsonl 中查找对话记录。 */
export async function findClaudeTranscript(sessionId: string, projectsDir: string): Promise<string | null> {
  if (!CLAUDE_SESSION_ID.test(sessionId)) return null;
  let dirs: string[];
  try {
    const { entries } = await directoryEntries(projectsDir, PROJECT_ENTRIES);
    dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const candidate = join(projectsDir, d, `${sessionId}.jsonl`);
    const canonical = await resolveTranscriptFile(candidate, projectsDir);
    if (canonical) return canonical;
  }
  return null;
}
