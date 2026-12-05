import { describe, it, expect } from 'vitest';
import { ChatStore } from '../../src/web/chat-store.js';
import type { ChatItem } from '../../src/shared/types.js';

const u = (id: string): ChatItem => ({ kind: 'user', id, ts: null, text: id });
const tool = (id: string, status: 'ok' | 'pending'): ChatItem => ({
  kind: 'tool', id, ts: null, name: 'Bash', summary: 'Bash · x', status, input: '{}', output: status === 'ok' ? 'done' : null,
});

describe('ChatStore', () => {
  it('upsert replaces in place', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', items: [u('a'), u('b'), tool('t', 'pending')], before: 100 });
    s.upsert([tool('t', 'ok'), u('c')]);
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 't', 'c']);
    expect(s.items.value[2]).toMatchObject({ status: 'ok' });
  });

  it('prepend older', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', items: [u('c'), u('d')], before: 100 });
    s.prependOlder({ mode: 'chat', items: [u('a'), u('b')], before: null });
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(s.before.value).toBeNull();
  });

  it('prepend ignores items already present', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', items: [u('b'), u('c')], before: 50 });
    s.prependOlder({ mode: 'chat', items: [u('a'), u('b')], before: 10 });
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });
});
