// 对话记录按文件字节位置倒序扫描，只解析完整的 JSONL 行。
import { CHAT_EXCERPT_SUFFIX } from '../../shared/generated-copy.js';
import type { FileHandle } from 'node:fs/promises';
import type { ChatItem, ChatPage } from '../../shared/types.js';
import type { TranscriptRef } from '../agents/locate.js';
import { agyToolRefs, isAgyPromptRecord, parseAgyRecords } from './agy.js';
import { claudeToolRefs, isClaudePromptRecord, isClaudeTurnStart, parseClaudeRecords } from './claude.js';
import { codexToolRefs, isCodexPromptRecord, isCodexTurnStart, parseCodexRecords } from './codex.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { attachmentView, imageReader, type ImageScope, type ReadImages } from './images.js';

export interface TranscriptFormat {
  parse(records: unknown[], offsets?: number[], includeUnpairedResults?: boolean, readImages?: ReadImages): ChatItem[];
  isPromptRecord(rec: unknown): boolean;
  /** 打开对话时从哪条提问开始：不算中断标记和对 agent 中途提问的回答。 */
  startsTurn(rec: unknown): boolean;
  toolRefs(rec: unknown): { calls: string[]; results: string[] };
}

export const FORMATS: Record<NonNullable<TranscriptRef['format']>, TranscriptFormat> = {
  claude: { parse: parseClaudeRecords, isPromptRecord: isClaudePromptRecord, startsTurn: isClaudeTurnStart, toolRefs: claudeToolRefs },
  codex: { parse: parseCodexRecords, isPromptRecord: isCodexPromptRecord, startsTurn: isCodexTurnStart, toolRefs: codexToolRefs },
  agy: { parse: parseAgyRecords, isPromptRecord: isAgyPromptRecord, startsTurn: isAgyPromptRecord, toolRefs: agyToolRefs },
};

const CHUNK = 64 * 1024;
const PAGE_BYTES = 256 * 1024;
const DELTA_BYTES = 1024 * 1024;
const LOOKBACK_BYTES = 2 * 1024 * 1024;
const PAGE_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 512 * 1024;
const ITEM_BUDGET_BYTES = MAX_RESULT_BYTES - 1024;
const EXCERPT_CHARS = 64 * 1024;
// 打开对话时整轮显示的上限：低于单次响应上限和客户端窗口（120 项、约 512K 字符），给之后的实时消息留余量。
const TURN_PAGE_BYTES = 384 * 1024;
const TURN_PAGE_MAX_ITEMS = 100;
// 第一页往回找这一轮提问时最多读的原始记录。
const TURN_SCAN_BYTES = 8 * 1024 * 1024;

export interface RecordLine {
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

export function parseLines(buf: Buffer, base: number): RecordLine[] {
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

export async function scanBackward(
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

/** 显示对话时附带的读取：回复和工具结果里的图片，以及用户消息里的附件。 */
type View = { images: ReadImages; attachments: ((item: ChatItem) => ChatItem) | null };

function view(images: ImageContext | undefined, transcriptId: string): View | undefined {
  if (!images) return undefined;
  const scope = { ...images, transcriptId };
  return { images: imageReader(scope), attachments: attachmentView(scope) };
}

function parse(fmt: TranscriptFormat, records: RecordLine[], includeUnpairedResults = false, v?: View): ChatItem[] {
  const items = fmt.parse(records.map((r) => r.value), records.map((r) => r.offset), includeUnpairedResults, v?.images);
  return v?.attachments ? items.map(v.attachments) : items;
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

/** 页面大小按对话页实际显示的内容算（超长消息按截短后计），不按对话记录的原始字节。 */
function shownBytes(items: ChatItem[]): number {
  return Buffer.byteLength(JSON.stringify(items.map(clipMessage)));
}

function pageCut(scan: Scan, fmt: TranscriptFormat, minItems: number, maxBytes: number, allowSplit = false): number | undefined {
  // Prefer keeping tool interactions together. When the scan cannot find a safe boundary,
  // choose a page from the complete records it has rather than rejecting the conversation.
  const relaxed = scan.bytes >= LOOKBACK_BYTES;
  const records = scan.records;
  const cuts = allowSplit ? records.map((_, i) => i) : legalCuts(scan, fmt, relaxed);
  const shown = (cut: number) => parse(fmt, records.slice(cut));
  let low = 0;
  let high = cuts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const items = shown(cuts[mid]!);
    if (items.length >= minItems || shownBytes(items) >= maxBytes) low = mid + 1;
    else high = mid;
  }
  if (low > 0) {
    const cut = cuts[low - 1]!;
    const smaller = cuts[low];
    if (smaller !== undefined) {
      const items = shown(cut);
      // 较小的一页只有在确实有内容可显示时才优先：只剩隐藏记录的空页不如稍大的一页。
      if ((items.length > minItems || shownBytes(items) > maxBytes) && shown(smaller).length > 0) return smaller;
    }
    return cut;
  }
  return scan.atStart || relaxed ? cuts[0] : undefined;
}

/** 最近一次提问处或更早的最近合法截断点：这一轮的页面从这里开始。 */
function turnCut(scan: Scan, fmt: TranscriptFormat): number | undefined {
  const prompt = scan.records.findLastIndex((r) => fmt.startsTurn(r.value));
  if (prompt < 0) return undefined;
  return legalCuts(scan, fmt, scan.bytes >= LOOKBACK_BYTES).findLast((c) => c <= prompt);
}

function turnFits(items: ChatItem[]): boolean {
  return items.length <= TURN_PAGE_MAX_ITEMS && shownBytes(items) <= TURN_PAGE_BYTES;
}

/** 第一页：整轮放得下就从提问开始；这一轮很短时照常补足页面；放不下时只显示最新的一部分。 */
function firstPageCut(scan: Scan, fmt: TranscriptFormat, minItems: number, maxBytes: number): number | undefined {
  const fill = pageCut(scan, fmt, minItems, maxBytes);
  const turn = turnCut(scan, fmt);
  if (turn === undefined || (fill !== undefined && fill <= turn)) return fill;
  return turnFits(parse(fmt, scan.records.slice(turn))) ? turn : fill;
}

export class TranscriptChangedError extends Error {}

function fitsResponse(items: ChatItem[]): boolean {
  return Buffer.byteLength(JSON.stringify(items)) <= ITEM_BUDGET_BYTES;
}

function excerpt(text: string): string {
  const head = text.slice(0, EXCERPT_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}\n\n${CHAT_EXCERPT_SUFFIX}`;
}

function clipMessage(item: ChatItem): ChatItem {
  if (item.kind === 'user' && item.text.length > EXCERPT_CHARS && Buffer.byteLength(JSON.stringify(item)) > ITEM_BUDGET_BYTES) {
    return { ...item, text: excerpt(item.text), excerpt: true };
  }
  if (item.kind === 'assistant' && item.markdown.length > EXCERPT_CHARS && Buffer.byteLength(JSON.stringify(item)) > ITEM_BUDGET_BYTES) {
    return { ...item, markdown: excerpt(item.markdown), excerpt: true };
  }
  return item;
}

function boundedPage(fmt: TranscriptFormat, records: RecordLine[], historical: boolean, forced: boolean, v?: View) {
  function present(start: number, includeUnpairedResults: boolean) {
    const parsed = parse(fmt, records.slice(start), includeUnpairedResults, v);
    let clipped = false;
    const items = parsed.map((item): ChatItem => {
      const shown = clipMessage(item);
      clipped ||= shown !== item;
      if (historical && shown.kind === 'tool' && shown.status === 'pending') return { ...shown, status: 'unavailable' };
      return shown;
    });
    return { items, clipped };
  }

  const page = present(0, forced);
  if (fitsResponse(page.items)) return { items: page.items, start: 0, limited: page.clipped };

  // Prefer paging earlier complete records over silently dropping them to meet the wire budget.
  let low = 1;
  let high = records.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (fitsResponse(present(mid, true).items)) high = mid;
    else low = mid + 1;
  }
  const start = Math.min(low, records.length - 1);
  const suffix = present(start, true).items;
  const items: ChatItem[] = [];
  let bytes = 2;
  // A single JSONL record can contain many blocks that cannot be paged independently.
  for (let i = suffix.length - 1; i >= 0; i--) {
    const item = suffix[i]!;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > ITEM_BUDGET_BYTES) break;
    items.push(item);
  }
  return { items: items.reverse(), start, limited: true };
}

type ImageContext = Omit<ImageScope, 'transcriptId'>;

export async function readPage(
  source: TranscriptFile,
  fmt: TranscriptFormat,
  opts: { before?: number; minItems?: number; maxBytes?: number; transcriptId?: string; images?: ImageContext },
): Promise<ChatPage> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (opts.transcriptId !== undefined && opts.transcriptId !== transcriptId) throw new TranscriptChangedError();
    const boundary = Math.min(size, opts.before ?? size);
    const minItems = opts.minItems ?? 30;
    const maxBytes = opts.maxBytes ?? PAGE_BYTES;
    const first = opts.before === undefined;
    // 判断够不够要解析已读的记录，所以只在读取量翻倍时检查一次（64 KiB、128 KiB……）。
    let nextCheck = 0;
    const scan = await scanBackward(file, boundary, (s) => {
      if (!s.atStart && s.bytes < nextCheck) return false;
      nextCheck = s.bytes * 2;
      if (pageCut(s, fmt, minItems, maxBytes) === undefined) return false;
      if (!first || s.atStart || turnCut(s, fmt) !== undefined) return true;
      // 还没找到这一轮的提问：已读的部分都属于这一轮，放不下整轮时就不必再往前找。
      return !turnFits(parse(fmt, s.records));
    }, first ? TURN_SCAN_BYTES : PAGE_SCAN_BYTES);
    const cut = first ? firstPageCut(scan, fmt, minItems, maxBytes) : pageCut(scan, fmt, minItems, maxBytes);
    const forced = cut === undefined && !scan.atStart;
    const start = cut ?? (forced ? pageCut(scan, fmt, minItems, maxBytes, true) : undefined) ?? 0;
    const records = scan.records.slice(start);
    const page = boundedPage(fmt, records, opts.before !== undefined && boundary < size, forced, view(opts.images, transcriptId));
    // If the window contains only a fragment of one huge record, advance the older cursor
    // by a full window so the next page can reach records before it.
    const before = records[page.start]?.offset ?? (scan.atStart ? 0 : boundary - scan.bytes);
    return {
      mode: 'chat', items: page.items, before: before || null, end: scan.end ?? 0, transcriptId,
      ...((forced || page.limited) ? { limited: true as const } : {}),
    };
  } finally {
    await file.close();
  }
}

export type TranscriptDelta = { reset: true } | { reset: false; items: ChatItem[]; end: number };

export async function readSince(
  source: TranscriptFile, fmt: TranscriptFormat, after: number, expectedId?: string, images?: ImageContext,
): Promise<TranscriptDelta> {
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
    const v = view(images, transcriptId);
    const older = parse(fmt, records.filter((r) => r.next <= after), false, v);
    const previous = new Map(older.map((item) => [item.id, JSON.stringify(item)]));
    const items = parse(fmt, records, false, v).filter((item) => previous.get(item.id) !== JSON.stringify(item)).map(clipMessage);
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

/** 从文件末尾 64 KiB 里由新到旧找第一行可显示的内容。 */
async function lastLine(source: TranscriptFile, fmt: TranscriptFormat, withTools: boolean): Promise<string | null> {
  const { file, size } = await openTranscript(source);
  try {
    const { records } = await scanBackward(file, size, () => false, CHUNK);
    const items = parse(fmt, records);
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (withTools && it.kind === 'tool' && !it.resultOnly) return it.summary;
      // 运行中只看这一轮：走到用户消息还没有动作，就不拿上一轮的回复充数
      if (withTools && it.kind === 'user') return null;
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

/** 列表预览：最后一条 agent 回复的第一行纯文本，只读文件末尾 64 KiB。 */
export function lastAssistantLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null> {
  return lastLine(source, fmt, false);
}

/** 运行中的预览：最近一次工具调用的摘要和最近一句回复里更新的那个，只读文件末尾 64 KiB。 */
export function lastActionLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null> {
  return lastLine(source, fmt, true);
}
