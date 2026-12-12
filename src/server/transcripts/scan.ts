import type { FileHandle } from 'node:fs/promises';

export const CHUNK = 64 * 1024;

export interface RecordLine {
  offset: number;
  next: number;
  value: unknown;
}

export interface Scan {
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
  maxBytes: number,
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
