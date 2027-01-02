import type { ChatItem, ChatPage } from '../../shared/types.js';
import { compactTools, type ToolScope } from './tool-details.js';
import { compactMessages } from './message-details.js';
import { openTranscript, type OpenTranscript, type TranscriptFile } from './file.js';
import { CHUNK, parseLines, scanBackward, type Scan, type RecordLine } from './scan.js';
import {
  ITEM_BUDGET_BYTES, LOOKBACK_BYTES, clipMessage, fitsResponse, legalCuts, parse, view,
  type ImageContext, type TranscriptFormat, type View,
} from './records.js';

export { FORMATS, type TranscriptFormat } from './records.js';
export { scanBackward, parseLines, type RecordLine } from './scan.js';
export { readSince, type TranscriptDelta } from './delta.js';
export { lastActionLine, lastAssistantLine } from './preview.js';

const PAGE_BYTES = 256 * 1024;
const PAGE_SCAN_BYTES = 2 * 1024 * 1024;
// 更早的页读满 2 MiB 还凑不够这么多条时（夹着截图之类的大记录）接着往前读，最多读到 OLDER_SCAN_BYTES。
const OLDER_MIN_ITEMS = 15;
const OLDER_SCAN_BYTES = 8 * 1024 * 1024;
// 打开对话时整轮显示的上限：低于单次响应上限和客户端窗口（360 项、约 1M 字符），给之后的实时消息留余量。
const TURN_PAGE_BYTES = 384 * 1024;
const TURN_PAGE_MAX_ITEMS = 100;
// 第一页往回找这一轮提问时最多读的原始记录。
const TURN_SCAN_BYTES = 8 * 1024 * 1024;

/** 页面大小按对话页实际显示的内容算（超长消息按截短后计），不按对话记录的原始字节。 */
function shownBytes(items: ChatItem[]): number {
  return Buffer.byteLength(JSON.stringify(items.map(clipMessage)));
}

// 一次请求的尾边界固定。向前扩展时相同偏移对应相同后缀，只记数量和大小，不保留正文。
const MAX_PAGE_MEASURES = 128;
type Measures = Map<number, { count: number; bytes: number }>;

function pageCut(scan: Scan, fmt: TranscriptFormat, cuts: number[], minItems: number, maxBytes: number, memo: Measures, atLeast = 0) {
  const shown = (cut: number) => {
    const key = scan.records[cut]!.offset;
    const known = memo.get(key);
    if (known) return known;
    const items = parse(fmt, scan.records.slice(cut));
    // 超过数量目标时两处判断都不需要序列化。
    const result = { count: items.length, bytes: items.length > minItems ? 0 : shownBytes(items) };
    if (memo.size < MAX_PAGE_MEASURES) memo.set(key, result);
    return result;
  };
  let low = 0;
  let high = cuts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const items = shown(cuts[mid]!);
    if (items.count >= minItems || items.bytes >= maxBytes) low = mid + 1;
    else high = mid;
  }
  if (low > 0) {
    const cut = cuts[low - 1]!;
    const smaller = cuts[low];
    if (smaller !== undefined) {
      const items = shown(cut);
      // 较小的一页只有在确实有内容可显示时才优先：只剩隐藏记录的空页不如稍大的一页。
      if ((items.count > minItems || items.bytes > maxBytes) && shown(smaller).count > 0) return smaller;
    }
    return cut;
  }
  const oldest = cuts[0];
  if (scan.atStart || oldest === undefined) return oldest;
  if (scan.bytes < LOOKBACK_BYTES) return undefined;
  return atLeast === 0 || scan.bytes >= OLDER_SCAN_BYTES || shown(oldest).count >= atLeast ? oldest : undefined;
}

/** 最近一次提问处或更早的最近合法截断点：这一轮的页面从这里开始。 */
function turnCut(scan: Scan, fmt: TranscriptFormat, cuts: number[]): number | undefined {
  const prompt = scan.records.findLastIndex((r) => fmt.startsTurn(r.value));
  if (prompt < 0) return undefined;
  return cuts.findLast((c) => c <= prompt);
}

function turnFits(items: ChatItem[]): boolean {
  return items.length <= TURN_PAGE_MAX_ITEMS && shownBytes(items) <= TURN_PAGE_BYTES;
}

/** 第一页：整轮放得下就从提问开始；这一轮很短时照常补足页面；放不下时只显示最新的一部分。 */
function firstPageCut(scan: Scan, fmt: TranscriptFormat, fill: number | undefined, turn: number | undefined) {
  if (turn === undefined || (fill !== undefined && fill <= turn)) return fill;
  return turnFits(parse(fmt, scan.records.slice(turn))) ? turn : fill;
}

export class TranscriptChangedError extends Error {}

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
  // Never advance start past the last record that still yields visible items.
  let vLow = 0;
  let vHigh = records.length - 1;
  while (vLow < vHigh) {
    const mid = Math.ceil((vLow + vHigh) / 2);
    if (present(mid, true).items.length > 0) vLow = mid;
    else vHigh = mid - 1;
  }
  const lastVisible = vLow;
  let low = 1;
  let high = lastVisible + 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (fitsResponse(present(mid, true).items)) high = mid;
    else low = mid + 1;
  }
  const start = Math.min(low, lastVisible);
  const suffix = present(start, true).items;
  const items: ChatItem[] = [];
  let bytes = 2;
  // A single JSONL record can contain many blocks that cannot be paged independently.
  for (let i = suffix.length - 1; i >= 0; i--) {
    const item = suffix[i]!;
    bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length > 0 ? 1 : 0);
    if (bytes > ITEM_BUDGET_BYTES) break;
    items.push(item);
  }
  return { items: items.reverse(), start, limited: true };
}

export async function readPage(
  source: TranscriptFile,
  fmt: TranscriptFormat,
  opts: { before?: number; minItems?: number; maxBytes?: number; transcriptId?: string; images?: ImageContext; tools?: ToolScope },
): Promise<ChatPage> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (opts.transcriptId !== undefined && opts.transcriptId !== transcriptId) throw new TranscriptChangedError();
    const boundary = Math.min(size, opts.before ?? size);
    const minItems = opts.minItems ?? 30;
    const maxBytes = opts.maxBytes ?? PAGE_BYTES;
    const first = opts.before === undefined;
    // 判断够不够要解析已读的记录，所以只在读取量翻倍时检查一次（64 KiB、128 KiB……），读满 2 MiB 时也检查。
    const memo: Measures = new Map();
    function measure(s: Scan) {
      const cuts = legalCuts(s, fmt, s.bytes >= LOOKBACK_BYTES);
      const fill = pageCut(s, fmt, cuts, minItems, maxBytes, memo, first ? 0 : Math.min(OLDER_MIN_ITEMS, minItems));
      const turn = first ? turnCut(s, fmt, cuts) : undefined;
      return { fill, turn, bytes: s.bytes };
    }
    let nextCheck = 0;
    let last: ReturnType<typeof measure> | undefined;
    const scan = await scanBackward(file, boundary, (s) => {
      if (!s.atStart && s.bytes < nextCheck) return false;
      nextCheck = s.bytes < LOOKBACK_BYTES ? Math.min(s.bytes * 2, LOOKBACK_BYTES) : s.bytes * 2;
      last = measure(s);
      if (last.fill === undefined) return false;
      if (!first || s.atStart || last.turn !== undefined) return true;
      // 还没找到这一轮的提问：已读的部分都属于这一轮，放不下整轮时就不必再往前找。
      return !turnFits(parse(fmt, s.records));
    }, first ? TURN_SCAN_BYTES : OLDER_SCAN_BYTES);
    const { fill, turn } = last?.bytes === scan.bytes ? last : measure(scan);
    const cut = first ? firstPageCut(scan, fmt, fill, turn) : fill;
    const forced = cut === undefined && !scan.atStart;
    const start = cut ?? (forced ? pageCut(scan, fmt, scan.records.map((_, i) => i), minItems, maxBytes, memo) : undefined) ?? 0;
    const records = scan.records.slice(start);
    const v = view(opts.images, transcriptId);
    const page = boundedPage(fmt, records, opts.before !== undefined && boundary < size, forced, v);
    // If the window contains only a fragment of one huge record, advance the older cursor
    // by a full window so the next page can reach records before it.
    const before = records[page.start]?.offset ?? (scan.atStart ? 0 : boundary - scan.bytes);
    const shown = records.slice(page.start);
    const items = opts.tools
      ? compactMessages(compactTools(page.items, shown, fmt, opts.tools, transcriptId), shown, fmt, opts.tools, transcriptId, v)
      : page.items;
    return {
      mode: 'chat', items, before: before || null, end: scan.end ?? 0, transcriptId,
      ...((forced || page.limited) ? { limited: true as const } : {}),
    };
  } finally {
    await file.close();
  }
}

async function lastCompleteOffset(file: OpenTranscript['file'], size: number, fallback: number): Promise<number> {
  if (size <= fallback) return fallback;
  const tail = await scanBackward(file, size, (s) => s.end !== null, Math.min(size - fallback, LOOKBACK_BYTES));
  return tail.end !== null && tail.end >= fallback ? tail.end : fallback;
}

/** 从指定记录偏移向后加载一页（用于对话索引跳转）。 */
export async function readPageFrom(
  source: TranscriptFile,
  fmt: TranscriptFormat,
  opts: { from: number; minItems?: number; maxBytes?: number; transcriptId?: string; images?: ImageContext; tools?: ToolScope },
): Promise<ChatPage> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (opts.transcriptId !== undefined && opts.transcriptId !== transcriptId) throw new TranscriptChangedError();
    const from = opts.from;
    if (!Number.isSafeInteger(from) || from < 0 || from >= size) throw new TranscriptChangedError();
    if (from > 0) {
      const prev = Buffer.allocUnsafe(1);
      const { bytesRead } = await file.read(prev, 0, 1, from - 1);
      if (bytesRead !== 1 || prev[0] !== 0x0a) throw new TranscriptChangedError();
    }

    const minItems = opts.minItems ?? 30;
    const maxBytes = opts.maxBytes ?? PAGE_BYTES;
    const limit = Math.min(size, from + PAGE_SCAN_BYTES);
    const records: RecordLine[] = [];
    let pos = from;
    let carry = Buffer.alloc(0);
    let carryOffset = from;
    let nextCheck = 0;

    while (pos < limit) {
      const len = Math.min(CHUNK, limit - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await file.read(buf, 0, len, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const lastNl = combined.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        const complete = combined.subarray(0, lastNl + 1);
        records.push(...parseLines(complete, carryOffset));
        carry = Buffer.from(combined.subarray(lastNl + 1));
        carryOffset += lastNl + 1;
      } else {
        carry = combined;
      }
      pos += bytesRead;

      const scannedBytes = pos - from;
      if (records.length > 0 && scannedBytes >= nextCheck) {
        nextCheck = Math.max(CHUNK, scannedBytes * 2);
        const parsed = parse(fmt, records);
        if (parsed.length >= TURN_PAGE_MAX_ITEMS || (parsed.length >= minItems && shownBytes(parsed) >= maxBytes)) {
          break;
        }
      }
    }

    if (records.length === 0) throw new TranscriptChangedError();

    const reachedEnd = pos >= size && carry.length === 0;
    const v = view(opts.images, transcriptId);
    const allParsed = parse(fmt, records, false, v);

    // 尽量在合法断点处截断尾部，避免把最后一个工具调用拆开；但绝不丢掉锚点记录（records[0]）。
    let keepCount = records.length;
    if (allParsed.length > TURN_PAGE_MAX_ITEMS || shownBytes(allParsed) > TURN_PAGE_BYTES || !fitsResponse(allParsed.map(clipMessage))) {
      let low = 1;
      let high = records.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const items = parse(fmt, records.slice(0, mid), false, v).map(clipMessage);
        const ok = items.length <= TURN_PAGE_MAX_ITEMS && shownBytes(items) <= TURN_PAGE_BYTES && fitsResponse(items);
        if (ok) low = mid;
        else high = mid - 1;
      }
      keepCount = Math.max(1, low);
    }

    // 如果截断前刚好在某条完整记录之后且还有后续，尽量回退到最近合法截断点（保留至少两条记录，避免退化成孤立提问）。
    if (keepCount < records.length && keepCount > 1) {
      const scanStub: Scan = { records, end: records.at(-1)!.next, atStart: from === 0, bytes: pos - from };
      const cuts = legalCuts(scanStub, fmt, true);
      const safeCut = cuts.findLast((c) => c > 1 && c <= keepCount);
      if (safeCut !== undefined) keepCount = safeCut;
    }

    const keptRecords = records.slice(0, keepCount);
    const lastNext = keptRecords.at(-1)!.next;
    const tailEnd = reachedEnd && keepCount === records.length
      ? lastNext
      : await lastCompleteOffset(file, size, lastNext);
    const hasNewer = lastNext < tailEnd;

    let limited = false;
    let items = parse(fmt, keptRecords, false, v).map((item): ChatItem => {
      const shown = clipMessage(item);
      limited ||= shown !== item;
      if (hasNewer && shown.kind === 'tool' && shown.status === 'pending') return { ...shown, status: 'unavailable' };
      return shown;
    });

    if (!fitsResponse(items)) {
      const fitted: ChatItem[] = [];
      let bytes = 2;
      for (const item of items) {
        const sizeOfItem = Buffer.byteLength(JSON.stringify(item)) + (fitted.length > 0 ? 1 : 0);
        if (fitted.length > 0 && bytes + sizeOfItem > ITEM_BUDGET_BYTES) break;
        bytes += sizeOfItem;
        fitted.push(item);
      }
      items = fitted;
      limited = true;
    }

    const finalItems = opts.tools
      ? compactMessages(compactTools(items, keptRecords, fmt, opts.tools, transcriptId), keptRecords, fmt, opts.tools, transcriptId, v)
      : items;
    return {
      mode: 'chat',
      items: finalItems,
      before: from > 0 ? from : null,
      end: tailEnd,
      transcriptId,
      ...(limited ? { limited: true as const } : {}),
      ...(hasNewer ? { hasNewer: true as const } : {}),
    };
  } finally {
    await file.close();
  }
}
