import { CHAT_EXCERPT_SUFFIX } from '../../shared/generated-copy.js';
import type { RecordLine, Scan } from './scan.js';
import type { ChatItem } from '../../shared/types.js';
import type { TranscriptRef } from '../agents/locate.js';
import { agyToolRefs, isAgyPromptRecord, parseAgyRecords } from './agy.js';
import { claudeToolRefs, isClaudePromptRecord, isClaudeTurnStart, parseClaudeRecords } from './claude.js';
import { codexToolRefs, isCodexPromptRecord, isCodexTurnStart, parseCodexRecords } from './codex-records.js';
import { attachmentView, imageReader, type ImageScope, type ReadImages } from './images.js';

export interface TranscriptFormat {
  parse(records: unknown[], offsets?: number[], includeUnpairedResults?: boolean, readImages?: ReadImages, summaryOnly?: boolean): ChatItem[];
  isPromptRecord(rec: unknown): boolean;
  /** 打开对话时从哪条提问开始：不算中断标记和对 agent 中途提问的回答。 */
  startsTurn(rec: unknown): boolean;
  toolRefs(rec: unknown): { calls: string[]; results: string[] };
}

export const FORMATS: Record<NonNullable<TranscriptRef['format']>, TranscriptFormat> = {
  claude: { parse: parseClaudeRecords, isPromptRecord: isClaudePromptRecord, startsTurn: isClaudeTurnStart, toolRefs: claudeToolRefs },
  codex: { parse: parseCodexRecords, isPromptRecord: isCodexPromptRecord, startsTurn: isCodexTurnStart, toolRefs: codexToolRefs },
  agy: { parse: parseAgyRecords, isPromptRecord: isAgyPromptRecord, startsTurn: isAgyPromptRecord, toolRefs: agyToolRefs },
};

export const LOOKBACK_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 512 * 1024;
export const ITEM_BUDGET_BYTES = MAX_RESULT_BYTES - 1024;
const EXCERPT_CHARS = 64 * 1024;

export type ImageContext = Omit<ImageScope, 'transcriptId'>;

/** 显示对话时附带的读取：回复和工具结果里的图片，以及用户消息里的附件。 */
export type View = { images: ReadImages; attachments: ((item: ChatItem) => ChatItem) | null };

export function view(images: ImageContext | undefined, transcriptId: string): View | undefined {
  if (!images) return undefined;
  const scope = { ...images, transcriptId };
  return { images: imageReader(scope), attachments: attachmentView(scope) };
}

export function parse(fmt: TranscriptFormat, records: RecordLine[], includeUnpairedResults = false, v?: View): ChatItem[] {
  const items = fmt.parse(records.map((r) => r.value), records.map((r) => r.offset), includeUnpairedResults, v?.images);
  return v?.attachments ? items.map(v.attachments) : items;
}

/** Tool intervals cover every cut after a call through its last result. */
export function legalCuts(scan: Scan, fmt: TranscriptFormat, ignorePending = false): number[] {
  const { records } = scan;
  const spans = new Int32Array(records.length + 1);
  const calls = new Map<string, { at: number; prompt: number; paired: boolean }>();
  let nextPrompt = records.length;
  const prompts = records.map((r) => fmt.isPromptRecord(r.value));
  const nextPrompts = prompts.map(() => records.length);
  for (let i = records.length - 1; i >= 0; i--) {
    nextPrompts[i] = nextPrompt;
    if (prompts[i]) nextPrompt = i;
  }
  function cover(from: number, until: number) {
    if (from >= until) return;
    spans[from]!++;
    spans[until]!--;
  }
  for (const [i, record] of records.entries()) {
    const refs = fmt.toolRefs(record.value);
    for (const id of refs.calls) calls.set(id, { at: i, prompt: nextPrompts[i]!, paired: false });
    for (const id of refs.results) {
      const call = calls.get(id);
      cover(call ? call.at + 1 : 0, i + 1);
      if (call) call.paired = true;
    }
  }
  if (!ignorePending) {
    for (const call of calls.values()) {
      if (!call.paired) cover(call.at + 1, call.prompt);
    }
  }
  const cuts: number[] = [];
  let crossing = 0;
  for (let i = 0; i < records.length; i++) {
    crossing += spans[i]!;
    if (crossing === 0 || (i === 0 && scan.atStart)) cuts.push(i);
  }
  return cuts;
}

export function fitsResponse(items: ChatItem[]): boolean {
  return Buffer.byteLength(JSON.stringify(items)) <= ITEM_BUDGET_BYTES;
}

function excerpt(text: string): string {
  const head = text.slice(0, EXCERPT_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  return `${head}\n\n${CHAT_EXCERPT_SUFFIX}`;
}

export function clipMessage(item: ChatItem): ChatItem {
  if ((item.kind === 'user' || item.kind === 'compact') && item.text.length > EXCERPT_CHARS && Buffer.byteLength(JSON.stringify(item)) > ITEM_BUDGET_BYTES) {
    return { ...item, text: excerpt(item.text), excerpt: true };
  }
  if (item.kind === 'assistant' && item.markdown.length > EXCERPT_CHARS && Buffer.byteLength(JSON.stringify(item)) > ITEM_BUDGET_BYTES) {
    return { ...item, markdown: excerpt(item.markdown), excerpt: true };
  }
  return item;
}
