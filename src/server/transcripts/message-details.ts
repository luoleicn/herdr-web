// 很长的用户消息（多半是贴的日志）和压缩上下文的摘要：页面里只发开头，点「展开全文」时再按位置读全文。
// 位置的签发和校验与工具详情相同：签名绑定窗格、工作目录、格式和文件身份，读出后再核对内容。
import { timingSafeEqual } from 'node:crypto';
import type { ChatItem } from '../../shared/types.js';
import { opaqueIdentity } from '../identity.js';
import { openTranscript, type TranscriptFile } from './file.js';
import { FORMATS, parse, view, type ImageContext, type TranscriptFormat, type View } from './records.js';
import { parseLines, type RecordLine } from './scan.js';
import type { ToolScope } from './tool-details.js';

type Message = Extract<ChatItem, { kind: 'user' | 'compact' }>;

/** 不超过这么多字的消息照常整段发送。 */
const INLINE_CHARS = 4000;
/** 长消息先发的开头，够折叠时显示的几行。 */
const HEAD_CHARS = 1200;
/** 要高于页面截断单条消息的长度（约 512 KiB），被截断的消息点开后才读得到全文。 */
const MAX_TEXT_CHARS = 2_000_000;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const RANGE = /^(\d{1,16}):(\d{1,8})$/;
const HASH = /^[a-f0-9]{64}$/;

function isMessage(item: ChatItem): item is Message {
  return item.kind === 'user' || item.kind === 'compact';
}

function fingerprint(item: Message) {
  return opaqueIdentity('message-content', [item.kind, item.id, item.text]);
}

function signature(scope: ToolScope, transcriptId: string, locator: string) {
  return opaqueIdentity('message-location', [scope.paneId, scope.cwd, scope.format, transcriptId, locator]);
}

function head(text: string): string {
  return text.slice(0, HEAD_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}

export function compactMessages(
  items: ChatItem[], records: RecordLine[], fmt: TranscriptFormat, scope: ToolScope, transcriptId: string, v?: View,
): ChatItem[] {
  const wanted = new Set(items.filter((i) => isMessage(i) && i.text.length > INLINE_CHARS).map((i) => i.id));
  if (!wanted.size) return items;
  // 消息是一行记录就能还原的：只解析够长的那几行，同一个 ID 出现两次就不签发
  const found = new Map<string, { record: RecordLine; item: Message } | null>();
  for (const record of records) {
    const bytes = record.next - record.offset;
    if (bytes <= INLINE_CHARS || bytes > MAX_READ_BYTES) continue;
    for (const item of parse(fmt, [record], false, v)) {
      if (!isMessage(item) || !wanted.has(item.id)) continue;
      found.set(item.id, found.has(item.id) ? null : { record, item });
    }
  }
  return items.map((item) => {
    if (!isMessage(item) || !wanted.has(item.id)) return item;
    const hit = found.get(item.id);
    if (!hit || hit.item.kind !== item.kind || hit.item.text.length > MAX_TEXT_CHARS) return item;
    // 单独解析那一行得到的必须就是页面里这条消息的全文；对不上（比如文字还依赖前后的记录）就照常整段发
    const same = item.excerpt ? hit.item.text.startsWith(item.text.slice(0, HEAD_CHARS)) : hit.item.text === item.text;
    if (!same) return item;
    const locator = `${hit.record.offset}:${hit.record.next - hit.record.offset}.${fingerprint(hit.item)}`;
    const { excerpt: _excerpt, ...rest } = item;
    return { ...rest, text: head(hit.item.text), textToken: `${locator}.${signature(scope, transcriptId, locator)}` };
  });
}

/** 先校验签名及当前文件身份，再读那一行，最后核对内容以防原地覆盖。 */
export async function readMessageText(source: TranscriptFile, scope: ToolScope, token: string, images?: ImageContext): Promise<string | null> {
  const fields = token.split('.');
  const [range, digest, mac] = fields;
  if (fields.length !== 3 || !range || !digest || !mac || !HASH.test(digest) || !HASH.test(mac)) return null;
  const match = RANGE.exec(range);
  if (!match) return null;
  const start = Number(match[1]);
  const length = Number(match[2]);
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    const expected = signature(scope, transcriptId, range + '.' + digest);
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
    if (!Number.isSafeInteger(start) || !length || length > MAX_READ_BYTES || start + length > size) return null;
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(buf, 0, length, start);
    if (bytesRead !== length) return null;
    const lines = parseLines(buf, start);
    if (lines.length !== 1 || lines[0]!.next !== start + length) return null;
    for (const item of parse(FORMATS[scope.format], lines, false, view(images, transcriptId))) {
      if (isMessage(item) && fingerprint(item) === digest) return item.text;
    }
    return null;
  } finally {
    await file.close();
  }
}
