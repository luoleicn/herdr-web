import { timingSafeEqual } from 'node:crypto';
import type { ChatItem, ToolDetails } from '../../shared/types.js';
import { opaqueIdentity } from '../identity.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { FORMATS, parse, type TranscriptFormat } from './records.js';
import { parseLines, type RecordLine } from './scan.js';

type Tool = Extract<ChatItem, { kind: 'tool' }>;
export type ToolScope = { paneId: string; cwd: string; format: keyof typeof FORMATS };

const INLINE_BYTES = 1024;
const MAX_DETAIL_BYTES = 128 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const RANGE = /^(\d{1,16}):(\d{1,8})$/;
const HASH = /^[a-f0-9]{64}$/;

function detailsOf(tool: Tool): ToolDetails {
  return { input: tool.input, output: tool.output, ...(tool.diff ? { diff: tool.diff } : {}) };
}

function fingerprint(tool: Tool, details: ToolDetails) {
  return opaqueIdentity('tool-content', [tool.id, tool.name, tool.status, details]);
}

function signature(scope: ToolScope, transcriptId: string, locator: string) {
  return opaqueIdentity('tool-location', [scope.paneId, scope.cwd, scope.format, transcriptId, locator]);
}

/** 仅为能独立还原的工具签发位置。分离的历史结果仍内联，方便向前翻页时合并。 */
export function compactTools(items: ChatItem[], records: RecordLine[], fmt: TranscriptFormat, scope: ToolScope, transcriptId: string): ChatItem[] {
  const large = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== 'tool' || item.resultOnly || item.status === 'unavailable') continue;
    const bytes = Buffer.byteLength(JSON.stringify(detailsOf(item)));
    if (bytes > INLINE_BYTES && bytes <= MAX_DETAIL_BYTES) large.set(item.id, bytes);
  }
  if (!large.size) return items;

  const calls = new Map<string, RecordLine>();
  const results = new Map<string, RecordLine>();
  for (const record of records) {
    const refs = fmt.toolRefs(record.value);
    for (const [ids, index] of [[refs.calls, calls], [refs.results, results]] as const) {
      for (const id of ids) {
        if (!large.has(id)) continue;
        if (index.has(id)) large.delete(id);
        else index.set(id, record);
      }
    }
  }
  return items.map((item) => {
    if (item.kind !== 'tool' || !large.has(item.id)) return item;
    const call = calls.get(item.id);
    const result = results.get(item.id);
    if (!call || (result && result.offset <= call.offset) || (!result && item.status !== 'pending')) return item;
    const lines = result ? [call, result] : [call];
    if (lines.reduce((sum, r) => sum + r.next - r.offset, 0) > MAX_READ_BYTES) return item;
    const ranges = lines.map((r) => r.offset + ':' + (r.next - r.offset)).join(',');
    const locator = ranges + '.' + fingerprint(item, detailsOf(item));
    const detailToken = locator + '.' + signature(scope, transcriptId, locator);
    const compact: Tool = {
      ...item, input: '', output: null, detailToken,
      ...(item.diff ? { diff: item.diff.map((file) => ({ ...file, hunks: [] })) } : {}),
    };
    const summaryBytes = Buffer.byteLength(JSON.stringify(detailsOf(compact))) + detailToken.length + 32;
    return summaryBytes < large.get(item.id)! ? compact : item;
  });
}

/** 先校验签名及当前文件身份，再按字节读取调用与结果，最后核对内容以防原地覆盖。 */
export async function readToolDetails(source: TranscriptFile, scope: ToolScope, token: string): Promise<ToolDetails | null> {
  const fields = token.split('.');
  const [ranges, digest, mac] = fields;
  if (fields.length !== 3 || !ranges || !digest || !mac || !HASH.test(digest) || !HASH.test(mac)) return null;
  const parts = ranges.split(',');
  if (parts.length > 2) return null;
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    const expected = signature(scope, transcriptId, ranges + '.' + digest);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
    const records: RecordLine[] = [];
    let remaining = MAX_READ_BYTES;
    for (const range of parts) {
      const match = RANGE.exec(range);
      if (!match) return null;
      const start = Number(match[1]);
      const length = Number(match[2]);
      if (!Number.isSafeInteger(start) || !length || length > remaining || start + length > size) return null;
      remaining -= length;
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buf, 0, length, start);
      if (bytesRead !== length) return null;
      const lines = parseLines(buf, start);
      if (lines.length !== 1 || lines[0]!.next !== start + length) return null;
      records.push(lines[0]!);
    }
    for (const item of parse(FORMATS[scope.format], records)) {
      if (item.kind !== 'tool') continue;
      const details = detailsOf(item);
      if (fingerprint(item, details) === digest) return details;
    }
    return null;
  } finally {
    await file.close();
  }
}
