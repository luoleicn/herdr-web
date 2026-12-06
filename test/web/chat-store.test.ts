import { describe, it, expect } from 'vitest';
import { ChatStore, MAX_CHAT_ITEMS } from '../../src/web/chat-store.js';
import type { ChatItem } from '../../src/shared/types.js';

const u = (id: string): ChatItem => ({ kind: 'user', id, ts: null, text: id });
const tool = (id: string, status: 'ok' | 'pending'): ChatItem => ({
  kind: 'tool', id, ts: null, name: 'Bash', summary: 'Bash · x', status, input: '{}', output: status === 'ok' ? 'done' : null,
});

describe('ChatStore', () => {
  it('upsert replaces in place', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [u('a'), u('b'), tool('t', 'pending')], before: 100, end: 220 });
    s.upsert([tool('t', 'ok'), u('c')]);
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 't', 'c']);
    expect(s.items.value[2]).toMatchObject({ status: 'ok' });
  });

  it('prepend older', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [u('c'), u('d')], before: 100, end: 220 });
    s.prependOlder({ mode: 'chat', transcriptId: 'transcript', items: [u('a'), u('b')], before: null, end: 100 });
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(s.before.value).toBeNull();
    expect(s.end.value).toBe(220);
  });

  it('prepend ignores items already present', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [u('b'), u('c')], before: 50, end: 200 });
    s.prependOlder({ mode: 'chat', transcriptId: 'transcript', items: [u('a'), u('b')], before: 10, end: 50 });
    expect(s.items.value.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('joins a tool result with its call when older history is loaded', () => {
    const s = new ChatStore();
    s.setInitial({
      mode: 'chat', transcriptId: 'transcript', before: 100, end: 220, limited: true,
      items: [{ ...tool('t', 'ok'), summary: '工具结果', input: '', resultOnly: true } as ChatItem, u('new')],
    });
    s.prependOlder({ mode: 'chat', transcriptId: 'transcript', before: null, end: 100, items: [u('old'), tool('t', 'pending')] });
    expect(s.items.value.map((item) => item.id)).toEqual(['old', 't', 'new']);
    expect(s.items.value[1]).toMatchObject({ summary: 'Bash · x', input: '{}', status: 'ok', output: 'done' });
    expect(s.items.value[1]).not.toHaveProperty('resultOnly');
    expect(s.transcriptLimited.value).toBe(true);
  });

  it('advances the resume position and accepts a new position on reset', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [], before: null, end: 100 });
    s.upsert([], 150);
    s.upsert([], 120);
    expect(s.end.value).toBe(150);
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [], before: null, end: 80 });
    expect(s.end.value).toBe(80);
  });

  it('bounds both live and historical windows while preserving the resume cursor', () => {
    const s = new ChatStore();
    s.setInitial({ mode: 'chat', transcriptId: 'transcript', items: [u('initial')], before: 100, end: 200 });
    s.upsert(Array.from({ length: MAX_CHAT_ITEMS }, (_, i) => u(`live-${i}`)), 300);
    expect(s.items.value[0]?.id).toBe('live-0');
    expect(s.items.value).toHaveLength(MAX_CHAT_ITEMS);
    expect(s.trimmed.value).toBe(true);
    expect(s.cursor()?.after).toBe(300);
    s.prependOlder({ mode: 'chat', transcriptId: 'transcript', items: [u('history')], before: null, end: 100 });
    s.upsert([u('more-live')], 400);
    expect(s.items.value[0]?.id).toBe('history');
    expect(s.items.value).toHaveLength(MAX_CHAT_ITEMS);
    expect(s.cursor()?.after).toBe(400);
  });

  it('flags newer messages that do not fit while reviewing history', () => {
    const s = new ChatStore();
    const page = (prefix: string, before: number | null) => ({
      mode: 'chat' as const, transcriptId: 'transcript', items: Array.from({ length: 40 }, (_, i) => u(`${prefix}-${i}`)), before, end: 900,
    });
    s.setInitial(page('latest', 600));
    s.prependOlder(page('older', 300));
    s.prependOlder(page('oldest', 100));
    expect(s.items.value).toHaveLength(MAX_CHAT_ITEMS);
    expect(s.newer.value).toBe(false);
    s.upsert([u('reply')], 950);
    expect(s.newer.value).toBe(true);
    s.setInitial(page('latest', 600));
    expect(s.newer.value).toBe(false);
  });
});
