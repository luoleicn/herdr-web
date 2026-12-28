import { describe, it, expect } from 'vitest';
import { turnEnds } from '../../src/web/turn-ends.js';
import type { ChatItem } from '../../src/shared/types.js';

const user = (id: string, ts: number | null, extra: Partial<Extract<ChatItem, { kind: 'user' }>> = {}): ChatItem =>
  ({ kind: 'user', id, ts, text: '合成提问', ...extra });
const reply = (id: string, ts: number | null): ChatItem => ({ kind: 'assistant', id, ts, markdown: '合成回复' });
const tool = (id: string, ts: number | null): ChatItem =>
  ({ kind: 'tool', id, ts, name: 'Bash', summary: 'npm test', status: 'ok', input: '', output: null });
const compact = (id: string, ts: number | null): ChatItem => ({ kind: 'compact', id, ts, text: '合成摘要' });
const ends = (items: ChatItem[], settled = true) => Object.fromEntries(turnEnds(items, settled));

describe('turnEnds', () => {
  it('ends each turn at its last reply', () => {
    expect(ends([user('u1', 100), reply('a1', 110), tool('t1', 120), reply('a2', 130), user('u2', 200), reply('a3', 210)])).toEqual({
      a2: { startedAt: 100, at: 130, startOnly: false },
      a3: { startedAt: 200, at: 210, startOnly: false },
    });
  });

  it('keeps progress notes inside the turn', () => {
    const note = (id: string, ts: number): ChatItem => ({ kind: 'note', id, ts, text: '合成小结' });
    expect(ends([user('u1', 100), note('n1', 105), tool('t1', 110), note('n2', 120), reply('a1', 130)])).toEqual({
      a1: { startedAt: 100, at: 130, startOnly: false },
    });
  });

  it('leaves the last turn open until it has settled', () => {
    expect(ends([user('u1', 100), reply('a1', 110), user('u2', 200), reply('a2', 210)], false)).toEqual({
      a1: { startedAt: 100, at: 110, startOnly: false },
    });
  });

  it('keeps messages added mid-turn inside the same turn', () => {
    expect(ends([user('u1', 100), reply('a1', 110), user('m1', 115, { midTurn: true }), reply('a2', 130)])).toEqual({
      a2: { startedAt: 100, at: 130, startOnly: false },
    });
  });

  it('ends an interrupted turn at the interruption mark', () => {
    expect(ends([user('u1', 100), tool('t1', 110), user('x1', 150, { text: '[Request interrupted by user]' }), user('u2', 200)])).toEqual({
      x1: { startedAt: 100, at: 150, startOnly: false },
    });
  });

  it('marks a turn that stops at a tool, whose record only has the start time', () => {
    expect(ends([user('u1', 100), reply('a1', 110), tool('t1', 120)])).toEqual({ t1: { startedAt: 100, at: 120, startOnly: true } });
  });

  it('treats a message with only attachments as a new turn', () => {
    expect(ends([user('u1', 100), reply('a1', 110), user('u2', 200, { text: '', files: [{ name: 'build.log' }] }), reply('a2', 210)])).toEqual({
      a1: { startedAt: 100, at: 110, startOnly: false },
      a2: { startedAt: 200, at: 210, startOnly: false },
    });
  });

  it('ends a turn whose question is not loaded, without a start time', () => {
    expect(ends([reply('a1', 110), user('u2', 200)])).toEqual({ a1: { startedAt: null, at: 110, startOnly: false } });
  });

  it('ignores a compaction summary written after the reply', () => {
    expect(ends([user('u1', 100), reply('a1', 110), compact('c1', 500), user('u2', 600)])).toEqual({
      a1: { startedAt: 100, at: 110, startOnly: false },
    });
  });

  it('shows nothing for an unanswered question or an unknown time', () => {
    expect(ends([user('u1', 100), user('u2', 200), reply('a2', null)])).toEqual({});
  });
});
