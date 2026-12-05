import { signal } from '@preact/signals';
import type { ChatItem, ChatPage } from '../shared/types';

export class ChatStore {
  readonly items = signal<ChatItem[]>([]);
  readonly before = signal<number | null>(null);

  setInitial(p: ChatPage): void {
    this.items.value = p.items;
    this.before.value = p.before;
  }

  prependOlder(p: ChatPage): void {
    const have = new Set(this.items.value.map((i) => i.id));
    this.items.value = [...p.items.filter((i) => !have.has(i.id)), ...this.items.value];
    this.before.value = p.before;
  }

  /** 同 id 原地替换，新 id 追加到末尾。 */
  upsert(items: ChatItem[]): void {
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
}
