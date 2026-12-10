import { batch, signal } from '@preact/signals';
import type { ChatCursor, ChatItem, ChatPage } from '../shared/types';

export const MAX_CHAT_ITEMS = 120;
const MAX_CHAT_CHARS = 512 * 1024;

function itemChars(item: ChatItem) {
  if (item.kind === 'user' || item.kind === 'compact') return item.text.length;
  if (item.kind === 'assistant') return item.markdown.length;
  return item.input.length + (item.output?.length ?? 0) + item.summary.length;
}

function bounded(items: ChatItem[], fromStart: boolean): ChatItem[] {
  const kept: ChatItem[] = [];
  let chars = 0;
  for (let i = 0; i < items.length && i < MAX_CHAT_ITEMS; i++) {
    const item = items[fromStart ? i : items.length - 1 - i]!;
    chars += itemChars(item);
    if (kept.length > 0 && chars > MAX_CHAT_CHARS) break;
    kept.push(item);
  }
  return fromStart ? kept : kept.reverse();
}

export class ChatStore {
  readonly items = signal<ChatItem[]>([]);
  readonly before = signal<number | null>(null);
  readonly end = signal<number | null>(null);
  readonly trimmed = signal(false);
  readonly transcriptLimited = signal(false);
  /** 看历史时窗口已满、新消息放不下：界面要提示或自动回到最新，不能悄悄丢掉。 */
  readonly newer = signal(false);
  private transcriptId: string | null = null;
  private reviewingHistory = false;
  private tailDropped = false;

  cursor(): ChatCursor | null {
    const after = this.end.peek();
    return after === null || !this.transcriptId ? null : { after, transcriptId: this.transcriptId };
  }

  setInitial(p: ChatPage): void {
    this.transcriptId = p.transcriptId;
    this.reviewingHistory = false;
    this.tailDropped = false;
    batch(() => {
      this.newer.value = false;
      const items = bounded(p.items, false);
      this.items.value = items;
      this.trimmed.value = items.length < p.items.length;
      this.transcriptLimited.value = p.limited === true;
      this.before.value = this.trimmed.value ? null : p.before;
      this.end.value = p.end;
    });
  }

  prependOlder(p: ChatPage): void {
    this.reviewingHistory = true;
    const current = this.items.value;
    const have = new Map(current.map((i) => [i.id, i]));
    const joined = new Set<string>();
    const older: ChatItem[] = [];
    for (const item of p.items) {
      const existing = have.get(item.id);
      if (!existing) older.push(item);
      else if (existing.kind === 'tool' && existing.resultOnly && item.kind === 'tool' && !item.resultOnly) {
        older.push({ ...item, status: existing.status, output: existing.output });
        joined.add(item.id);
      }
    }
    batch(() => {
      const all = [...older, ...current.filter((item) => !joined.has(item.id))];
      const items = bounded(all, true);
      this.items.value = items;
      if (items.length < all.length) {
        this.trimmed.value = true;
        this.tailDropped = true;
      }
      if (p.limited) this.transcriptLimited.value = true;
      this.before.value = p.before;
    });
  }

  /** 用户自己滚回底部且尾部尚未被历史窗口裁掉时，恢复实时跟随。 */
  followLive(): void {
    if (!this.tailDropped && !this.newer.peek()) {
      this.reviewingHistory = false;
    }
  }

  /** 同 id 原地替换，新 id 追加到末尾。 */
  upsert(items: ChatItem[], end?: number): void {
    batch(() => {
      if (items.length > 0) {
        const next = [...this.items.value];
        const index = new Map(next.map((i, n) => [i.id, n]));
        for (const it of items) {
          const at = index.get(it.id);
          if (at === undefined) {
            index.set(it.id, next.length);
            next.push(it);
          } else {
            next[at] = it;
          }
        }
        const kept = bounded(next, this.reviewingHistory);
        this.items.value = kept;
        if (kept.length < next.length) {
          this.trimmed.value = true;
          if (!this.reviewingHistory) this.before.value = null;
          // 看历史时保留的是最早的一段，被截掉的正是最新的消息
          else {
            this.tailDropped = true;
            this.newer.value = true;
          }
        }
      }
      if (end !== undefined) this.end.value = Math.max(this.end.value ?? 0, end);
    });
  }
}
