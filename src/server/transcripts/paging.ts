// 对话记录按文件字节位置倒序扫描，只解析完整的 JSONL 行。
import type { FileHandle } from 'node:fs/promises';
import type { ChatItem, ChatPage } from '../../shared/types.js';
import { claudeToolRefs, isClaudePromptRecord, parseClaudeRecords } from './claude.js';
import { codexToolRefs, isCodexPromptRecord, parseCodexRecords } from './codex.js';
import { openTranscript, type TranscriptFile } from './file.js';

export interface TranscriptFormat {
  parse(records: unknown[], offsets?: number[]): ChatItem[];
  isPromptRecord(rec: unknown): boolean;
  toolRefs(rec: unknown): { calls: string[]; results: string[] };
}

export const FORMATS: Record<'claude' | 'codex', TranscriptFormat> = {
  claude: { parse: parseClaudeRecords, isPromptRecord: isClaudePromptRecord, toolRefs: claudeToolRefs },
  codex: { parse: parseCodexRecords, isPromptRecord: isCodexPromptRecord, toolRefs: codexToolRefs },
};

const CHUNK = 64 * 1024;
const PAGE_BYTES = 256 * 1024;
const DELTA_BYTES = 1024 * 1024;
const LOOKBACK_BYTES = 2 * 1024 * 1024;
const PAGE_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 512 * 1024;

interface RecordLine {
  offset: number;
  next: number;
  value: unknown;
}

interface Scan {
  records: RecordLine[];
  end: number | null;
  atStart: boolean;
  bytes: number;
}

function parseLines(buf: Buffer, base: number): RecordLine[] {
  const records: RecordLine[] = [];
  for (let start = 0; start < buf.length;) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) break;
    let value: unknown;
    try {
      value = JSON.parse(buf.toString('utf8', start, nl));
    } catch {
      // 损坏的完整行仍占用文件位置。
    }
    records.push({ offset: base + start, next: base + nl + 1, value });
    start = nl + 1;
  }
  return records;
}

async function scanBackward(
  file: FileHandle,
  end: number,
  stop: (scan: Scan) => boolean,
  maxBytes = Infinity,
): Promise<Scan> {
  const scan: Scan = { records: [], end: null, atStart: end === 0, bytes: 0 };
  const floor = Math.max(0, end - maxBytes);
  let pos = end;
  let parts: Buffer[] = [];
  while (pos > floor) {
    const len = Math.min(CHUNK, pos - floor);
    let chunk = Buffer.alloc(len);
    pos -= len;
    const { bytesRead } = await file.read(chunk, 0, len, pos);
    if (bytesRead !== len) throw new Error('Transcript changed while reading');
    scan.bytes += len;
    scan.atStart = pos === 0;
    if (scan.end === null) {
      const last = chunk.lastIndexOf(0x0a);
      if (last < 0) continue;
      scan.end = pos + last + 1;
      chunk = chunk.subarray(0, last + 1);
    }
    const first = chunk.indexOf(0x0a);
    if (!scan.atStart && first < 0) {
      parts.push(chunk);
      continue;
    }
    const cut = scan.atStart ? 0 : first + 1;
    const complete = parts.length ? Buffer.concat([chunk.subarray(cut), ...parts.reverse()]) : chunk.subarray(cut);
    scan.records = parseLines(complete, pos + cut).concat(scan.records);
    parts = cut ? [chunk.subarray(0, cut)] : [];
    if (stop(scan)) break;
  }
  return scan;
}

function parse(fmt: TranscriptFormat, records: RecordLine[]): ChatItem[] {
  return fmt.parse(records.map((r) => r.value), records.map((r) => r.offset));
}

/** Tool intervals cover every cut after a call through its last result. */
function legalCuts(scan: Scan, fmt: TranscriptFormat, ignorePending = false): number[] {
  const { records } = scan;
  const spans = new Int32Array(records.length + 1);
  const calls = new Map<string, { at: number; prompt: number; paired: boolean }>();
  let nextPrompt = records.length;
  const prompts = records.map((r) => fmt.isPromptRecord(r.value));
  const nextPrompts = prompts.map(() => records.length);
  for (let i = records.length - 1; i >= 0; i--) {
    nextPrompts[i] = nextPrompt;
    if (prompts[i]) nextPrompt = i;
  }
  function cover(from: number, until: number) {
    if (from >= until) return;
    spans[from]!++;
    spans[until]!--;
  }
  for (const [i, record] of records.entries()) {
    const refs = fmt.toolRefs(record.value);
    for (const id of refs.calls) calls.set(id, { at: i, prompt: nextPrompts[i]!, paired: false });
    for (const id of refs.results) {
      const call = calls.get(id);
      cover(call ? call.at + 1 : 0, i + 1);
      if (call) call.paired = true;
    }
  }
  if (!ignorePending) {
    for (const call of calls.values()) {
      if (!call.paired) cover(call.at + 1, call.prompt);
    }
  }
  const cuts: number[] = [];
  let crossing = 0;
  for (let i = 0; i < records.length; i++) {
    crossing += spans[i]!;
    if (crossing === 0 || (i === 0 && scan.atStart)) cuts.push(i);
  }
  return cuts;
}

function pageCut(scan: Scan, fmt: TranscriptFormat, minItems: number, maxBytes: number): number | undefined {
  // A long pending call may yield an oversized page. Completed pairs always stay together.
  const relaxed = scan.bytes >= LOOKBACK_BYTES;
  const cuts = legalCuts(scan, fmt, relaxed);
  const records = scan.records;
  let low = 0;
  let high = cuts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const cut = cuts[mid]!;
    const bytes = scan.end! - records[cut]!.offset;
    if (bytes >= maxBytes || parse(fmt, records.slice(cut)).length >= minItems) low = mid + 1;
    else high = mid;
  }
  if (low > 0) {
    const cut = cuts[low - 1]!;
    const smaller = cuts[low];
    if (smaller !== undefined && (scan.end! - records[cut]!.offset > maxBytes || parse(fmt, records.slice(cut)).length > minItems)) {
      return smaller;
    }
    return cut;
  }
  return scan.atStart || relaxed ? cuts[0] : undefined;
}

export class TranscriptChangedError extends Error {}
export class TranscriptLimitError extends Error {}

function fitsResponse(items: ChatItem[]): boolean {
  // Include headroom for the surrounding page or live-message metadata.
  return Buffer.byteLength(JSON.stringify(items)) <= MAX_RESULT_BYTES - 1024;
}

export async function readPage(
  source: TranscriptFile,
  fmt: TranscriptFormat,
  opts: { before?: number; minItems?: number; maxBytes?: number; transcriptId?: string },
): Promise<ChatPage> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (opts.transcriptId !== undefined && opts.transcriptId !== transcriptId) throw new TranscriptChangedError();
    let cut: number | undefined;
    const scan = await scanBackward(file, Math.min(size, opts.before ?? size), (s) => {
      cut = pageCut(s, fmt, opts.minItems ?? 30, opts.maxBytes ?? PAGE_BYTES);
      return cut !== undefined;
    }, PAGE_SCAN_BYTES);
    if (cut === undefined && !scan.atStart) throw new TranscriptLimitError();
    const records = scan.records.slice(cut ?? 0);
    const items = parse(fmt, records);
    if (!fitsResponse(items)) throw new TranscriptLimitError();
    return { mode: 'chat', items, before: records[0]?.offset || null, end: scan.end ?? 0, transcriptId };
  } finally {
    await file.close();
  }
}

export type TranscriptDelta = { reset: true } | { reset: false; items: ChatItem[]; end: number };

export async function readSince(source: TranscriptFile, fmt: TranscriptFormat, after: number, expectedId?: string): Promise<TranscriptDelta> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (expectedId !== undefined && transcriptId !== expectedId) return { reset: true };
    if (!Number.isSafeInteger(after) || after < 0 || after > size) return { reset: true };

    let tail = size;
    if (size - after > DELTA_BYTES) {
      // Only complete records count toward the reset threshold. A large unfinished line
      // would otherwise cause the client to reload the same page repeatedly.
      const newest = await scanBackward(file, size, () => true, Math.min(size - after, LOOKBACK_BYTES));
      tail = newest.end ?? after;
      if (tail - after > DELTA_BYTES) return { reset: true };
    }
    if (after === tail) return { reset: false, items: [], end: after };

    let cut: number | undefined;
    const scan = await scanBackward(file, tail, (s) => {
      if (s.end !== null && s.end <= after) return true;
      cut = legalCuts(s, fmt).findLast((i) => s.records[i]!.offset <= after);
      return cut !== undefined;
    }, tail - after + LOOKBACK_BYTES);
    const end = scan.end ?? 0;
    if (end < after) return { reset: true };
    if (end === after) return { reset: false, items: [], end };
    if (cut === undefined) return { reset: true };

    const records = scan.records.slice(cut);
    const older = parse(fmt, records.filter((r) => r.next <= after));
    const previous = new Map(older.map((item) => [item.id, JSON.stringify(item)]));
    const items = parse(fmt, records).filter((item) => previous.get(item.id) !== JSON.stringify(item));
    return fitsResponse(items) ? { reset: false, items, end } : { reset: true };
  } finally {
    await file.close();
  }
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
export async function lastAssistantLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null> {
  const { file, size } = await openTranscript(source);
  try {
    const { records } = await scanBackward(file, size, () => false, CHUNK);
    const items = parse(fmt, records);
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === 'assistant') {
        const line = plainLine(it.markdown);
        if (line) return line;
      }
    }
    return null;
  } finally {
    await file.close();
  }
}
