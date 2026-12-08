// 运行中的这一轮：从最近一条用户消息起数工具调用（每个调用 ID 算一步）。
// 记住读到的字节位置，之后只解析新追加的完整行；第一次或对不上时往回最多读 2 MiB 找这一轮的开头。
import { openTranscript, type TranscriptFile } from './file.js';
import { parseLines, scanBackward, type RecordLine, type TranscriptFormat } from './paging.js';

export interface TurnState {
  transcriptId: string;
  /** 已解析到的位置，总在一行的末尾。 */
  end: number;
  /** 这一轮开头不在读取范围内时为 null，直到下一条用户消息。 */
  steps: number | null;
  startedAt: number | null;
}

export const TURN_LOOKBACK_BYTES = 2 * 1024 * 1024;
export const TURN_APPEND_BYTES = 1024 * 1024;

function promptTime(fmt: TranscriptFormat, value: unknown): number | null {
  return fmt.parse([value]).find((i) => i.kind === 'user')?.ts ?? null;
}

function fold(fmt: TranscriptFormat, state: TurnState, records: RecordLine[]): void {
  for (const r of records) {
    if (fmt.isPromptRecord(r.value)) {
      state.steps = 0;
      state.startedAt = promptTime(fmt, r.value);
    } else if (state.steps !== null) {
      state.steps += fmt.toolRefs(r.value).calls.length;
    }
  }
}

export async function readTurn(source: TranscriptFile, fmt: TranscriptFormat, prev?: TurnState): Promise<TurnState> {
  const { file, size, transcriptId } = await openTranscript(source);
  try {
    if (prev && prev.transcriptId === transcriptId && prev.end <= size && size - prev.end <= TURN_APPEND_BYTES) {
      if (size === prev.end) return prev;
      const buf = Buffer.alloc(size - prev.end);
      const { bytesRead } = await file.read(buf, 0, buf.length, prev.end);
      const records = parseLines(buf.subarray(0, bytesRead), prev.end);
      if (records.length === 0) return prev;
      const next = { ...prev, end: records.at(-1)!.next };
      fold(fmt, next, records);
      return next;
    }

    // 新扫描的记录加在最前面，只检查新加的那部分有没有用户消息。
    let checked = 0;
    const scan = await scanBackward(file, size, (s) => {
      const fresh = s.records.length - checked;
      checked = s.records.length;
      return s.records.slice(0, fresh).some((r) => fmt.isPromptRecord(r.value));
    }, TURN_LOOKBACK_BYTES);
    const state: TurnState = { transcriptId, end: scan.end ?? 0, steps: null, startedAt: null };
    const start = scan.records.findLastIndex((r) => fmt.isPromptRecord(r.value));
    if (start >= 0) fold(fmt, state, scan.records.slice(start));
    return state;
  } finally {
    await file.close();
  }
}
