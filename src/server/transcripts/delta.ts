import { compactTools, type ToolScope } from './tool-details.js';
import { compactMessages } from './message-details.js';
import { openTranscript, type OpenTranscript, type TranscriptFile } from './file.js';
import { scanBackward } from './scan.js';
import { LOOKBACK_BYTES, clipMessage, fitsResponse, legalCuts, parse, view, type ImageContext, type TranscriptFormat } from './records.js';
import type { ChatItem } from '../../shared/types.js';

const DELTA_BYTES = 1024 * 1024;

export type TranscriptDelta = { reset: true } | { reset: false; items: ChatItem[]; end: number };

export async function readSince(
  source: TranscriptFile, fmt: TranscriptFormat, after: number, expectedId?: string, images?: ImageContext,
): Promise<TranscriptDelta> {
  const opened = await openTranscript(source);
  try {
    return await readOpenedSince(opened, fmt, after, expectedId, images);
  } finally {
    await opened.file.close();
  }
}

async function lastNewlineInRange(file: OpenTranscript['file'], from: number, to: number): Promise<number | null> {
  const buf = Buffer.allocUnsafe(64 * 1024);
  let last: number | null = null;
  for (let pos = from; pos < to;) {
    const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, to - pos), pos);
    if (bytesRead === 0) break;
    const nl = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (nl >= 0) last = pos + nl + 1;
    pos += bytesRead;
  }
  return last;
}

export async function readOpenedSince(
  { file, size, transcriptId }: OpenTranscript, fmt: TranscriptFormat, after: number, expectedId?: string, images?: ImageContext, tools?: ToolScope,
): Promise<TranscriptDelta> {
  if (expectedId !== undefined && transcriptId !== expectedId) return { reset: true };
  if (!Number.isSafeInteger(after) || after < 0 || after > size) return { reset: true };

  let tail = size;
  if (size - after > DELTA_BYTES) {
    // Only complete records count toward the reset threshold. A large unfinished line
    // would otherwise cause the client to reload the same page repeatedly.
    const newest = await scanBackward(file, size, () => true, Math.min(size - after, LOOKBACK_BYTES));
    if (newest.end !== null) {
      tail = newest.end;
    } else if (size - newest.bytes <= after) {
      tail = after;
    } else {
      // 未写完的尾行超过了 LOOKBACK_BYTES：从 after 往后有上限地探查，避免漏掉它前面的完整记录
      const scannedFrom = size - newest.bytes;
      const limit = Math.min(scannedFrom, after + DELTA_BYTES + 1);
      const found = await lastNewlineInRange(file, after, limit);
      tail = found ?? after;
    }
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
  const changed = parse(fmt, records, false, v).filter((item) => previous.get(item.id) !== JSON.stringify(item)).map(clipMessage);
  const items = tools ? compactMessages(compactTools(changed, records, fmt, tools, transcriptId), records, fmt, tools, transcriptId, v) : changed;
  return fitsResponse(items) ? { reset: false, items, end } : { reset: true };
}
