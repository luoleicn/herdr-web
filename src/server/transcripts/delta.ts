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

export async function readOpenedSince(
  { file, size, transcriptId }: OpenTranscript, fmt: TranscriptFormat, after: number, expectedId?: string, images?: ImageContext,
): Promise<TranscriptDelta> {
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
}
