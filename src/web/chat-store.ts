import { batch, signal } from '@preact/signals';
import type { ChatCursor, ChatItem, ChatPage } from '../shared/types';

/** 第一页可能已有 100 条。往上翻会提前加载，太小会挤掉视口下方紧挨着的最新消息。 */
export const MAX_CHAT_ITEMS = 360;
const MAX_CHAT_CHARS = 1024 * 1024;

function itemChars(item: ChatItem) {
  if (item.kind === 'user' || item.kind === 'compact' || item.kind === 'note') return item.text.length;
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
  /** 看历史时最新一端已被窗口裁掉。 */
  readonly tailDropped = signal(false);
  private transcriptId: string | null = null;
  private reviewingHistory = false;

  cursor(): ChatCursor | null {
    const after = this.end.peek();
    return after === null || !this.transcriptId ? null : { after, transcriptId: this.transcriptId };
  }

  hasItem(id: string): boolean {
    return this.items.peek().some((item) => item.id === id);
  }

  setInitial(p: ChatPage): void {
    this.transcriptId = p.transcriptId;
    this.reviewingHistory = false;
    batch(() => {
      this.newer.value = false;
      this.tailDropped.value = false;
      const items = bounded(p.items, false);
      this.items.value = items;
      this.trimmed.value = items.length < p.items.length;
      this.transcriptLimited.value = p.limited === true;
      this.before.value = this.trimmed.value ? null : p.before;
      this.end.value = p.end;
    });
  }

  /** 索引跳转加载指定历史锚点片段：始终从目标提问开头保留，尾部还有更新内容时标记 tailDropped。 */
  setAnchored(p: ChatPage): void {
    this.transcriptId = p.transcriptId;
    const items = bounded(p.items, true);
    const clipped = items.length < p.items.length;
    const hasNewer = p.hasNewer === true || clipped;
    this.reviewingHistory = hasNewer;
    batch(() => {
      this.newer.value = false;
      this.tailDropped.value = hasNewer;
      this.items.value = items;
      this.trimmed.value = clipped || hasNewer;
      this.transcriptLimited.value = p.limited === true;
      this.before.value = p.before;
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
        older.push({
          ...item,
          status: existing.status,
          output: existing.output,
          ...(existing.images ? { images: existing.images } : {}),
          ...(existing.diff?.length ? { diff: existing.diff, input: '' } : {}),
        });
        joined.add(item.id);
      }
    }
    batch(() => {
      const all = [...older, ...current.filter((item) => !joined.has(item.id))];
      const items = bounded(all, true);
      this.items.value = items;
      if (items.length < all.length) {
        this.trimmed.value = true;
        this.tailDropped.value = true;
      }
      if (p.limited) this.transcriptLimited.value = true;
      this.before.value = p.before;
    });
  }

  /** 用户自己滚回底部且尾部尚未被历史窗口裁掉时，恢复实时跟随。 */
  followLive(): void {
    if (!this.tailDropped.peek() && !this.newer.peek()) {
      this.reviewingHistory = false;
    }
  }

  /** 同 id 原地替换，新 id 追加到末尾。 */
  upsert(items: ChatItem[], end?: number): void {
    batch(() => {
      if (items.length > 0) {
        const dropped = this.tailDropped.peek();
        const next = [...this.items.value];
        const index = new Map(next.map((i, n) => [i.id, n]));
        let skippedNew = false;
        for (const it of items) {
          const at = index.get(it.id);
          if (at === undefined) {
            if (dropped) {
              skippedNew = true;
            } else {
              index.set(it.id, next.length);
              next.push(it);
            }
          } else {
            next[at] = it;
          }
        }
        const kept = bounded(next, this.reviewingHistory);
        this.items.value = kept;
        if (skippedNew) this.newer.value = true;
        if (kept.length < next.length) {
          this.trimmed.value = true;
          if (!this.reviewingHistory) this.before.value = null;
          // 看历史时保留的是最早的一段，被截掉的正是最新的消息
          else {
            this.tailDropped.value = true;
            this.newer.value = true;
          }
        }
      }
      if (end !== undefined) this.end.value = Math.max(this.end.value ?? 0, end);
    });
  }
}
