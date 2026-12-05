import { batch, signal } from '@preact/signals';
import type { ChatCursor, ChatItem, ChatPage } from '../shared/types';

export class ChatStore {
  readonly items = signal<ChatItem[]>([]);
  readonly before = signal<number | null>(null);
  readonly end = signal<number | null>(null);
  private transcriptId: string | null = null;

  cursor(): ChatCursor | null {
    const after = this.end.peek();
    return after === null || !this.transcriptId ? null : { after, transcriptId: this.transcriptId };
  }

  setInitial(p: ChatPage): void {
    this.transcriptId = p.transcriptId;
    batch(() => {
      this.items.value = p.items;
      this.before.value = p.before;
      this.end.value = p.end;
    });
  }

  prependOlder(p: ChatPage): void {
    const have = new Set(this.items.value.map((i) => i.id));
    batch(() => {
      this.items.value = [...p.items.filter((i) => !have.has(i.id)), ...this.items.value];
      this.before.value = p.before;
    });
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
        this.items.value = next;
      }
      if (end !== undefined) this.end.value = Math.max(this.end.value ?? 0, end);
    });
  }
}
