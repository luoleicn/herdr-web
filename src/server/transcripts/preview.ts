import { openTranscript, type OpenTranscript, type TranscriptFile } from './file.js';
import { imageReader, type ImageScope } from './images.js';
import { CHUNK, scanBackward, type RecordLine } from './scan.js';
import { FORMATS, LOOKBACK_BYTES, type TranscriptFormat } from './records.js';

function plainLine(md: string): string {
  const line = md.slice(0, 8192)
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

export interface CardMessage {
  text: string;
  at: number | null;
  isReply: boolean;
}

/** 首页只认对话中实际显示的用户消息和回复。时间、摘要取自同一条完整记录。 */
export async function readCardMessage(
  { file, size, transcriptId }: OpenTranscript, scope: Omit<ImageScope, 'transcriptId'>,
): Promise<CardMessage | null> {
  const fmt = FORMATS[scope.format];
  const images = imageReader({ ...scope, transcriptId });
  let checked = 0;
  let message: CardMessage | null = null;
  await scanBackward(file, size, ({ records }) => {
    const fresh = records.length - checked;
    checked = records.length;
    for (let i = fresh - 1; i >= 0; i--) {
      const { value, offset } = records[i]!;
      const items = fmt.parse([value], [offset], false, images, true);
      const item = items.findLast((it) => it.kind === 'assistant' || it.kind === 'user');
      if (!item) continue;
      // 用户刚发出新问题时不沿用上一轮回复，也不把输入内容或附件路径展示在列表。
      message = {
        text: item.kind === 'assistant' ? plainLine(item.markdown) : '',
        at: item.ts,
        isReply: item.kind === 'assistant',
      };
      return true;
    }
    return false;
  }, LOOKBACK_BYTES);
  return message;
}

// 由新到旧检查已完整读出的记录。单独解析结果行不会配对之前的调用，也不构建 diff。
export function previewLine(records: RecordLine[], fmt: TranscriptFormat, withTools: boolean): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (withTools && fmt.startsTurn(r.value)) break;
    const items = fmt.parse([r.value], [r.offset], false, undefined, true);
    for (let j = items.length - 1; j >= 0; j--) {
      const it = items[j]!;
      if (withTools && it.kind === 'tool' && !it.resultOnly) return it.summary.slice(0, 120);
      if (it.kind === 'assistant') {
        const line = plainLine(it.markdown);
        if (line) return line;
      }
    }
  }
  return null;
}

export async function readPreview({ file, size }: OpenTranscript, fmt: TranscriptFormat, withTools: boolean) {
  let checked = 0;
  let line: string | null = null;
  await scanBackward(file, size, (scan) => {
    const fresh = scan.records.slice(0, scan.records.length - checked);
    checked = scan.records.length;
    line = previewLine(fresh, fmt, withTools);
    return line !== null || (withTools && fresh.some((r) => fmt.startsTurn(r.value)));
  }, withTools ? LOOKBACK_BYTES : CHUNK);
  return line;
}

async function lastLine(source: TranscriptFile, fmt: TranscriptFormat, withTools: boolean) {
  const opened = await openTranscript(source);
  try {
    return await readPreview(opened, fmt, withTools);
  } finally {
    await opened.file.close();
  }
}

/** 列表预览：最后一条 agent 回复的第一行纯文本，只读文件末尾 64 KiB。 */
export function lastAssistantLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null> {
  return lastLine(source, fmt, false);
}

/** 运行中的预览从末尾按需回扫，遇到本轮提问或达到 2 MiB 上限就停。 */
export function lastActionLine(source: TranscriptFile, fmt: TranscriptFormat): Promise<string | null> {
  return lastLine(source, fmt, true);
}
