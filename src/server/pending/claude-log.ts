// Claude Code 队列日志（queue-operation）有界尾部扫描与增量读取。
import type { PendingAttachment } from '../../shared/types.js';
import type { OpenTranscript } from '../transcripts/file.js';
import { CHUNK, parseLines, scanBackward, type RecordLine } from '../transcripts/scan.js';
import { extractClaudeMidTurnPrompt, isClaudePromptRecord, isClaudeTurnStart, isClaudeWrapper } from '../transcripts/claude.js';
import { imageMime } from '../transcripts/images.js';
import { splitAttachmentLines, uploadParts } from '../uploads/lines.js';
import { MAX_PENDING_SESSIONS, normalizePendingText, type ObservedInput, type QueueObservation } from './tracker.js';

export const CLAUDE_QUEUE_INITIAL_BYTES = 256 * 1024;
export const CLAUDE_QUEUE_MAX_INITIAL_BYTES = 1024 * 1024;
export const CLAUDE_QUEUE_INCREMENTAL_BYTES = 256 * 1024;
const MAX_SLOTS = 128;
const RECENT_POP_TTL_MS = 5_000;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rootPrefix(root: string): string {
  const clean = root.length > 1 ? root.replace(/\/+$/, '') || '/' : root;
  return clean === '/' ? '/' : `${clean}/`;
}

/** 从消息文本中剥离工作站上传路径并提取轻量附件元信息；同时清理被屏幕截断的半截路径。 */
export function stripPendingAttachments(
  raw: string,
  uploadRoot?: string,
): { text: string; attachments?: PendingAttachment[]; strippedTruncated: boolean } {
  if (!uploadRoot) return { text: raw, strippedTruncated: false };
  const attachments: PendingAttachment[] = [];
  const { text: afterLines, paths } = splitAttachmentLines(raw, uploadRoot);
  for (const path of paths) {
    const parts = uploadParts(path, uploadRoot);
    if (parts) attachments.push({ kind: imageMime(parts.name) ? 'image' : 'file', name: parts.name });
  }

  const prefix = rootPrefix(uploadRoot);
  let strippedTruncated = false;
  const text = afterLines.replace(/(^|\s)(?:附件|Attachment)\s*[:：]\s*(\S+)/g, (match, lead: string, token: string) => {
    const hasEllipsis = /(?:…|\.\.\.)$/.test(token);
    const bare = token.replace(/(?:…|\.\.\.)+$/, '');
    if (token.startsWith(prefix)) {
      if (!hasEllipsis) {
        const parts = uploadParts(token, uploadRoot);
        if (parts) {
          attachments.push({ kind: imageMime(parts.name) ? 'image' : 'file', name: parts.name });
          return lead === '\n' ? '\n' : '';
        }
      }
      strippedTruncated = true;
      return lead === '\n' ? '\n' : '';
    }
    if (hasEllipsis && bare.startsWith('/') && prefix.startsWith(bare)) {
      strippedTruncated = true;
      return lead === '\n' ? '\n' : '';
    }
    return match;
  }).replace(/[ \t]+\n/g, '\n').trim();

  return {
    text,
    ...(attachments.length ? { attachments } : {}),
    strippedTruncated,
  };
}

export interface ClaudeQueueSlot {
  key: string;
  content: string;
  visible: boolean;
  text: string;
  attachments?: PendingAttachment[];
}

export interface ConsumedPrompt {
  text: string;
  attachments?: PendingAttachment[];
}

export interface FoldResult {
  slots: ClaudeQueueSlot[];
  consumed: ConsumedPrompt[];
  popped: Array<{ normText: string; attKey: string }>;
  underflow: number;
}

function attKey(attachments?: PendingAttachment[]): string {
  return attachments?.length ? attachments.map((a) => `${a.kind}:${a.name}`).join('\0') : '';
}

function extractUserPromptText(rec: unknown): string | null {
  const mid = extractClaudeMidTurnPrompt(rec);
  if (mid !== null) return mid;
  if (!isClaudePromptRecord(rec)) return null;
  const content = ((rec as Obj).message as Obj).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((b): b is Obj => isObj(b) && b.type === 'text' && typeof b.text === 'string' && !isClaudeWrapper(b.text))
      .map((b) => b.text as string);
    return parts.length ? parts.join('\n') : null;
  }
  return null;
}

/** 按文件偏移顺序折叠 Claude 的 queue-operation 记录；内部通知仍占 FIFO 槽位但不对外展示。 */
export function foldClaudeQueueRecords(
  records: RecordLine[],
  initialSlots: readonly ClaudeQueueSlot[],
  opts?: {
    uploadRoot?: string;
    collectConsumed?: boolean;
    recentPops?: Array<{ normText: string; attKey: string; at: number }>;
  },
): FoldResult {
  const slots = initialSlots.map((s) => ({ ...s }));
  const consumed: ConsumedPrompt[] = [];
  const popped: Array<{ normText: string; attKey: string }> = [];
  const recent = opts?.recentPops;
  let underflow = 0;

  const recordPop = (slot: ClaudeQueueSlot) => {
    if (!slot.visible) return;
    const norm = normalizePendingText(slot.text);
    const ak = attKey(slot.attachments);
    popped.push({ normText: norm, attKey: ak });
    if (opts?.collectConsumed) consumed.push({ text: slot.text, attachments: slot.attachments });
  };

  for (const { offset, value } of records) {
    if (isObj(value) && value.type === 'queue-operation') {
      const op = value.operation;
      if (op === 'enqueue' && typeof value.content === 'string') {
        const visibleRaw = !isClaudeWrapper(value.content);
        const parsed = visibleRaw ? stripPendingAttachments(value.content, opts?.uploadRoot) : { text: '', attachments: undefined };
        const visible = visibleRaw && Boolean(parsed.text.trim() || parsed.attachments?.length);
        slots.push({
          key: `claude:${offset}`,
          content: value.content,
          visible,
          text: parsed.text,
          ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
        });
        if (slots.length > MAX_SLOTS) slots.shift();
      } else if (op === 'dequeue') {
        const head = slots.shift();
        if (head) recordPop(head);
        else underflow++;
      } else if (op === 'remove') {
        const content = typeof value.content === 'string' ? value.content : null;
        let removed: ClaudeQueueSlot | undefined;
        if (content !== null) {
          const idx = slots.findIndex((s) => s.content === content);
          if (idx >= 0) [removed] = slots.splice(idx, 1);
        }
        if (!removed) removed = slots.shift();
        if (removed) recordPop(removed);
        else underflow++;
      }
      continue;
    }

    if (!opts?.collectConsumed) continue;
    const direct = extractUserPromptText(value);
    if (direct === null) continue;
    const parsed = stripPendingAttachments(direct, opts.uploadRoot);
    const norm = normalizePendingText(parsed.text);
    const ak = attKey(parsed.attachments);
    if (!norm && !ak) continue;
    // 若同一次或刚刚的 dequeue/remove 已经核销过这条消息，不重复消费第二条相同内容
    const popIdx = popped.findIndex((p) => p.normText === norm && p.attKey === ak);
    if (popIdx >= 0) {
      popped.splice(popIdx, 1);
      continue;
    }
    if (recent) {
      const recentIdx = recent.findIndex((p) => p.normText === norm && p.attKey === ak);
      if (recentIdx >= 0) {
        recent.splice(recentIdx, 1);
        continue;
      }
    }
    consumed.push({ text: parsed.text, ...(parsed.attachments ? { attachments: parsed.attachments } : {}) });
  }

  return { slots, consumed, popped, underflow };
}

function toObservation(slots: readonly ClaudeQueueSlot[], partial: boolean): QueueObservation {
  const items: ObservedInput[] = [];
  for (const s of slots) {
    if (!s.visible) continue;
    items.push({
      key: s.key,
      text: s.text,
      mode: 'unknown',
      ...(s.attachments ? { attachments: s.attachments } : {}),
    });
  }
  return { state: partial ? 'partial' : 'known', items };
}

interface ReaderState {
  transcriptId: string;
  offset: number;
  size: number;
  mtimeMs: number;
  slots: ClaudeQueueSlot[];
  partial: boolean;
  recentPops: Array<{ normText: string; attKey: string; at: number }>;
}

export interface ClaudeQueueReadResult {
  observation: QueueObservation;
  consumed: ConsumedPrompt[];
}

async function readIncrementalRecords(opened: OpenTranscript, from: number, to: number): Promise<RecordLine[]> {
  const total = to - from;
  if (total <= 0) return [];
  const buf = Buffer.allocUnsafe(total);
  let pos = 0;
  while (pos < total) {
    const step = Math.min(CHUNK, total - pos);
    const { bytesRead } = await opened.file.read(buf, pos, step, from + pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
  }
  return parseLines(pos === total ? buf : buf.subarray(0, pos), from);
}

/** 复用已打开的 Claude 对话文件句柄，增量跟踪 queue-operation 队列状态。 */
export class ClaudeQueueReader {
  private readonly states = new Map<string, ReaderState>();
  private readonly now: () => number;

  constructor(opts?: { now?: () => number }) {
    this.now = opts?.now ?? Date.now;
  }

  private touch(paneId: string, state: ReaderState): void {
    if (this.states.has(paneId)) this.states.delete(paneId);
    else if (this.states.size >= MAX_PENDING_SESSIONS) {
      const oldest = this.states.keys().next();
      if (!oldest.done) this.states.delete(oldest.value);
    }
    this.states.set(paneId, state);
  }

  async read(paneId: string, opened: OpenTranscript, uploadRoot?: string): Promise<ClaudeQueueReadResult> {
    const now = this.now();
    const prev = this.states.get(paneId);

    if (prev && prev.transcriptId === opened.transcriptId && opened.size >= prev.offset) {
      prev.recentPops = prev.recentPops.filter((p) => now - p.at < RECENT_POP_TTL_MS);
      if (opened.size === prev.size && opened.mtimeMs === prev.mtimeMs) {
        this.touch(paneId, prev);
        return { observation: toObservation(prev.slots, prev.partial), consumed: [] };
      }
      if (opened.size - prev.offset <= CLAUDE_QUEUE_INCREMENTAL_BYTES) {
        const records = await readIncrementalRecords(opened, prev.offset, opened.size);
        const folded = foldClaudeQueueRecords(records, prev.slots, {
          uploadRoot,
          collectConsumed: true,
          recentPops: prev.recentPops,
        });
        const nextOffset = records.at(-1)?.next ?? prev.offset;
        for (const p of folded.popped) prev.recentPops.push({ ...p, at: now });
        if (prev.recentPops.length > MAX_SLOTS) prev.recentPops = prev.recentPops.slice(-MAX_SLOTS);
        const next: ReaderState = {
          transcriptId: opened.transcriptId,
          offset: nextOffset,
          size: opened.size,
          mtimeMs: opened.mtimeMs,
          slots: folded.slots,
          partial: prev.partial && folded.slots.length > 0,
          recentPops: prev.recentPops,
        };
        this.touch(paneId, next);
        return { observation: toObservation(next.slots, next.partial), consumed: folded.consumed };
      }
    }

    // 首次扫描或跨度过大/文件重置：先回扫 256 KiB，若未覆盖本轮起点或出队多于入队再扩至 1 MiB
    let scan = await scanBackward(
      opened.file,
      opened.size,
      (s) => s.bytes >= CLAUDE_QUEUE_INITIAL_BYTES && s.records.some((r) => isClaudeTurnStart(r.value)),
      CLAUDE_QUEUE_INITIAL_BYTES,
    );
    let folded = foldClaudeQueueRecords(scan.records, [], { uploadRoot });
    const needExpand = !scan.atStart && (folded.underflow > 0 || !scan.records.some((r) => isClaudeTurnStart(r.value)));
    if (needExpand) {
      scan = await scanBackward(
        opened.file,
        opened.size,
        (s) => {
          if (s.bytes < CLAUDE_QUEUE_INITIAL_BYTES) return false;
          if (!s.records.some((r) => isClaudeTurnStart(r.value))) return false;
          return foldClaudeQueueRecords(s.records, [], { uploadRoot }).underflow === 0;
        },
        CLAUDE_QUEUE_MAX_INITIAL_BYTES,
      );
      folded = foldClaudeQueueRecords(scan.records, [], { uploadRoot });
    }

    const partial = !scan.atStart && folded.underflow > 0;
    const state: ReaderState = {
      transcriptId: opened.transcriptId,
      offset: scan.end ?? 0,
      size: opened.size,
      mtimeMs: opened.mtimeMs,
      slots: folded.slots,
      partial,
      recentPops: [],
    };
    this.touch(paneId, state);
    return { observation: toObservation(state.slots, state.partial), consumed: [] };
  }

  delete(paneId: string): void {
    this.states.delete(paneId);
  }

  prune(livePaneIds: ReadonlySet<string>): void {
    for (const id of [...this.states.keys()]) {
      if (!livePaneIds.has(id)) this.states.delete(id);
    }
  }
}
