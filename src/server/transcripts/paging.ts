// 对话记录的分页与尾部读取：从文件末尾倒着按块读，不整文件读入。
import { open, stat } from 'node:fs/promises';
import type { ChatItem, ChatPage } from '../../shared/types.js';
import { isClaudePromptRecord, parseClaudeRecords } from './claude.js';
import { isCodexPromptRecord, parseCodexRecords } from './codex.js';

export interface TranscriptFormat {
  parse(records: unknown[]): ChatItem[];
  isPromptRecord(rec: unknown): boolean;
}

export const FORMATS: { claude: TranscriptFormat; codex: TranscriptFormat } = {
  claude: { parse: parseClaudeRecords, isPromptRecord: isClaudePromptRecord },
  codex: { parse: parseCodexRecords, isPromptRecord: isCodexPromptRecord },
};

const CHUNK = 64 * 1024;
const LATEST_TURN_LIMIT = 2 * 1024 * 1024;
const PREVIEW_LIMIT = 64 * 1024;

interface Rec {
  offset: number;
  value: unknown;
}

function parseLines(buf: Buffer, base: number): Rec[] {
  const out: Rec[] = [];
  let start = 0;
  while (start < buf.length) {
    let nl = buf.indexOf(0x0a, start);
    if (nl < 0) nl = buf.length;
    if (nl > start) {
      try {
        out.push({ offset: base + start, value: JSON.parse(buf.subarray(start, nl).toString('utf8')) });
      } catch {
        // 损坏的行跳过
      }
    }
    start = nl + 1;
  }
  return out;
}

/**
 * 从 end 往前按块读取完整的行（末尾不完整的行丢弃），每读一块调用一次 stop；
 * stop 返回 true 或读满 maxBytes 或读到文件开头时结束。
 */
async function scanBackward(
  path: string,
  end: number,
  stop: (recs: Rec[]) => boolean,
  maxBytes = Infinity,
): Promise<{ recs: Rec[]; atStart: boolean }> {
  const fh = await open(path, 'r');
  try {
    let pos = end;
    let pending: Buffer = Buffer.alloc(0);
    let aligned = false;
    let recs: Rec[] = [];
    let read = 0;
    while (pos > 0 && read < maxBytes) {
      const len = Math.min(CHUNK, pos);
      const chunk = Buffer.alloc(len);
      await fh.read(chunk, 0, len, pos - len);
      pos -= len;
      read += len;
      let data = Buffer.concat([chunk, pending]);
      if (!aligned) {
        const last = data.lastIndexOf(0x0a);
        if (last < 0) {
          pending = data;
          continue;
        }
        data = data.subarray(0, last + 1);
        aligned = true;
      }
      const cut = pos === 0 ? 0 : data.indexOf(0x0a) + 1;
      recs = parseLines(data.subarray(cut), pos + cut).concat(recs);
      pending = Buffer.from(data.subarray(0, cut));
      if (stop(recs)) break;
    }
    return { recs, atStart: pos === 0 };
  } finally {
    await fh.close();
  }
}

/** 一页：起点总落在一条用户 prompt 上（或文件开头），保证同一轮里的工具调用和结果在同一页。 */
export async function readPage(
  path: string,
  fmt: TranscriptFormat,
  opts: { before?: number; minItems?: number },
): Promise<ChatPage> {
  const minItems = opts.minItems ?? 30;
  const end = opts.before ?? (await stat(path)).size;
  if (end <= 0) return { mode: 'chat', items: [], before: null };

  let pageStart = -1;
  let items: ChatItem[] = [];
  const { recs } = await scanBackward(path, end, (recs) => {
    for (let i = recs.length - 1; i >= 0; i--) {
      if (!fmt.isPromptRecord(recs[i]!.value)) continue;
      const its = fmt.parse(recs.slice(i).map((r) => r.value));
      if (its.length >= minItems) {
        pageStart = recs[i]!.offset;
        items = its;
        return true;
      }
    }
    return false;
  });
  if (pageStart < 0) {
    pageStart = 0;
    items = fmt.parse(recs.map((r) => r.value));
  }
  return { mode: 'chat', items, before: pageStart > 0 ? pageStart : null };
}

/** 最近一轮（最后一条 prompt 到文件末尾），最多读 2 MiB。 */
export async function readLatestTurn(
  path: string,
  fmt: TranscriptFormat,
): Promise<{ items: ChatItem[]; size: number }> {
  const size = (await stat(path)).size;
  let from = -1;
  const { recs } = await scanBackward(
    path,
    size,
    (recs) => {
      for (let i = recs.length - 1; i >= 0; i--) {
        if (fmt.isPromptRecord(recs[i]!.value)) {
          from = i;
          return true;
        }
      }
      return false;
    },
    LATEST_TURN_LIMIT,
  );
  const slice = from >= 0 ? recs.slice(from) : recs;
  return { items: fmt.parse(slice.map((r) => r.value)), size };
}

function plainLine(md: string): string {
  const line = md
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('```'));
  if (!line) return '';
  const text = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** 列表预览：最后一条 agent 回复的第一行纯文本，只读文件末尾 64 KiB。 */
export async function lastAssistantLine(path: string, fmt: TranscriptFormat): Promise<string | null> {
  const size = (await stat(path)).size;
  const { recs } = await scanBackward(path, size, () => false, PREVIEW_LIMIT);
  const items = fmt.parse(recs.map((r) => r.value));
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'assistant') {
      const line = plainLine(it.markdown);
      if (line) return line;
    }
  }
  return null;
}
