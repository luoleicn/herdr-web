import type { ChatItem, ChatPage } from '../../shared/types.js';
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
