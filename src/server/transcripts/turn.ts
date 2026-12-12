// 运行中的这一轮：从最近一条用户消息起数工具调用（每个调用 ID 算一步）。
// 记住读到的字节位置，之后只解析新追加的完整行；第一次或对不上时往回最多读 2 MiB 找这一轮的开头。
import { openTranscript, type OpenTranscript, type TranscriptFile } from './file.js';
import { parseLines, scanBackward, type RecordLine } from './scan.js';
import { previewLine } from './preview.js';
import type { TranscriptFormat } from './records.js';

export interface TurnState {
  transcriptId: string;
  /** 已解析到的位置，总在一行的末尾。 */
  end: number;
  /** 这一轮开头不在读取范围内时为 null，直到下一条用户消息。 */
  steps: number | null;
  action: string | null;
  size: number;
  mtimeMs: number;
  startedAt: number | null;
}

export const TURN_LOOKBACK_BYTES = 2 * 1024 * 1024;
export const TURN_APPEND_BYTES = 1024 * 1024;

function promptTime(fmt: TranscriptFormat, value: unknown): number | null {
  return fmt.parse([value]).find((i) => i.kind === 'user')?.ts ?? null;
}

function fold(fmt: TranscriptFormat, state: TurnState, records: RecordLine[]): void {
  let start = 0;
  for (const [i, r] of records.entries()) {
    if (fmt.startsTurn(r.value)) {
      start = i + 1;
      state.action = null;
      state.steps = 0;
      state.startedAt = promptTime(fmt, r.value);
    } else if (state.steps !== null) {
      state.steps += fmt.toolRefs(r.value).calls.length;
    }
  }
  state.action = previewLine(records.slice(start), fmt, true) ?? state.action;
}

export async function readTurn(source: TranscriptFile, fmt: TranscriptFormat, prev?: TurnState): Promise<TurnState> {
  const opened = await openTranscript(source);
  try {
    return await readOpenedTurn(opened, fmt, prev);
  } finally {
    await opened.file.close();
  }
}

export async function readOpenedTurn(opened: OpenTranscript, fmt: TranscriptFormat, prev?: TurnState): Promise<TurnState> {
  const { file, size, transcriptId, mtimeMs } = opened;
  if (prev && prev.transcriptId === transcriptId && prev.size <= size) {
    if (prev.size === size && prev.mtimeMs === mtimeMs) return prev;
    if (prev.size < size && size - prev.end <= TURN_APPEND_BYTES) {
      const buf = Buffer.alloc(size - prev.end);
      const { bytesRead } = await file.read(buf, 0, buf.length, prev.end);
      if (bytesRead !== buf.length) throw new Error('Transcript changed while reading');
      const records = parseLines(buf, prev.end);
      const next = { ...prev, size, mtimeMs, end: records.at(-1)?.next ?? prev.end };
      fold(fmt, next, records);
      return next;
    }
  }

  let checked = 0;
  const scan = await scanBackward(file, size, (s) => {
    const fresh = s.records.length - checked;
    checked = s.records.length;
    return s.records.slice(0, fresh).some((r) => fmt.startsTurn(r.value));
  }, TURN_LOOKBACK_BYTES);
  const state: TurnState = { transcriptId, size, mtimeMs, end: scan.end ?? 0, steps: null, startedAt: null, action: null };
  const start = scan.records.findLastIndex((r) => fmt.startsTurn(r.value));
  fold(fmt, state, scan.records.slice(Math.max(0, start)));
  return state;
}
