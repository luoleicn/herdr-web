import type { ChatItem, ChatPage } from '../../shared/types.js';
import { compactTools, type ToolScope } from './tool-details.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { scanBackward, type Scan, type RecordLine } from './scan.js';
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
// 打开对话时整轮显示的上限：低于单次响应上限和客户端窗口（120 项、约 512K 字符），给之后的实时消息留余量。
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

function pageCut(scan: Scan, fmt: TranscriptFormat, cuts: number[], minItems: number, maxBytes: number, memo: Measures) {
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
  return scan.atStart || scan.bytes >= LOOKBACK_BYTES ? cuts[0] : undefined;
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
    // 判断够不够要解析已读的记录，所以只在读取量翻倍时检查一次（64 KiB、128 KiB……）。
    const memo: Measures = new Map();
    function measure(s: Scan) {
      const cuts = legalCuts(s, fmt, s.bytes >= LOOKBACK_BYTES);
      const fill = pageCut(s, fmt, cuts, minItems, maxBytes, memo);
      const turn = first ? turnCut(s, fmt, cuts) : undefined;
      return { fill, turn, bytes: s.bytes };
    }
    let nextCheck = 0;
    let last: ReturnType<typeof measure> | undefined;
    const scan = await scanBackward(file, boundary, (s) => {
      if (!s.atStart && s.bytes < nextCheck) return false;
      nextCheck = s.bytes * 2;
      last = measure(s);
      if (last.fill === undefined) return false;
      if (!first || s.atStart || last.turn !== undefined) return true;
      // 还没找到这一轮的提问：已读的部分都属于这一轮，放不下整轮时就不必再往前找。
      return !turnFits(parse(fmt, s.records));
    }, first ? TURN_SCAN_BYTES : PAGE_SCAN_BYTES);
    const { fill, turn } = last?.bytes === scan.bytes ? last : measure(scan);
    const cut = first ? firstPageCut(scan, fmt, fill, turn) : fill;
    const forced = cut === undefined && !scan.atStart;
    const start = cut ?? (forced ? pageCut(scan, fmt, scan.records.map((_, i) => i), minItems, maxBytes, memo) : undefined) ?? 0;
    const records = scan.records.slice(start);
    const page = boundedPage(fmt, records, opts.before !== undefined && boundary < size, forced, view(opts.images, transcriptId));
    // If the window contains only a fragment of one huge record, advance the older cursor
    // by a full window so the next page can reach records before it.
    const before = records[page.start]?.offset ?? (scan.atStart ? 0 : boundary - scan.bytes);
    const items = opts.tools ? compactTools(page.items, records.slice(page.start), fmt, opts.tools, transcriptId) : page.items;
    return {
      mode: 'chat', items, before: before || null, end: scan.end ?? 0, transcriptId,
      ...((forced || page.limited) ? { limited: true as const } : {}),
    };
  } finally {
    await file.close();
  }
}
