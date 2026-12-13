import { describe, it, expect } from 'vitest';
import { displayPath, editCounts, hunkQuote, lineMarks } from '../../src/web/changes.js';
import type { ChatItem, FileDiff } from '../../src/shared/types.js';

const ROOT = '/repo/my-project';
const tool = (id: string, diff?: FileDiff[]): ChatItem => ({ kind: 'tool', id, ts: null, name: 'Edit', summary: 'Edit', status: 'ok', input: '', output: null, ...(diff ? { diff } : {}) });
const user = (id: string, text: string): ChatItem => ({ kind: 'user', id, ts: null, text });
const file = (path: string, added: number, removed: number): FileDiff => ({ path, op: 'edit', added, removed, hunks: [] });

describe('paths', () => {
  it('shows paths inside the agent folder relative to it', () => {
    expect(displayPath(`${ROOT}/src/app.ts`, ROOT)).toBe('src/app.ts');
    expect(displayPath(`${ROOT}/src/app.ts`, `${ROOT}/`)).toBe('src/app.ts');
    expect(displayPath('/etc/hosts', ROOT)).toBe('/etc/hosts');
    expect(displayPath(`${ROOT}-other/a.ts`, ROOT)).toBe(`${ROOT}-other/a.ts`);
  });
});

describe('entry counts', () => {
  it('counts files and lines edited since the last prompt', () => {
    const items = [
      user('u1', '上一轮'), tool('t0', [file(`${ROOT}/old.ts`, 9, 9)]),
      user('u2', '这一轮'), tool('t1', [file(`${ROOT}/a.ts`, 2, 1)]), tool('t2', [file(`${ROOT}/a.ts`, 1, 0), file(`${ROOT}/b.ts`, 3, 0)]), tool('t3'),
    ];
    expect(editCounts(items, null)).toEqual({ files: 2, added: 6, removed: 1 });
  });

  it('starts a new turn for an attachment-only message', () => {
    const attached: ChatItem = { kind: 'user', id: 'u2', text: '', ts: null, files: [{ name: 'note.txt' }] };
    expect(editCounts([user('u1', '之前'), tool('t1', [file('a.ts', 1, 0)]), attached], 100))
      .toEqual({ files: 0, added: 0, removed: 0 });
  });

  it('keeps counting through an interrupt marker', () => {
    const items = [user('u1', '原来的问题'), tool('t1', [file(`${ROOT}/a.ts`, 1, 0)]), user('u2', '[Request interrupted by user]'), tool('t2', [file(`${ROOT}/b.ts`, 1, 0)])];
    expect(editCounts(items, null)).toEqual({ files: 2, added: 2, removed: 0 });
  });

  it('keeps counting through a mid-turn absorbed user prompt', () => {
    const mid: ChatItem = { kind: 'user', id: 'u-mid', ts: null, text: '顺便把类型也改下', midTurn: true };
    const items = [user('u1', '主任务'), tool('t1', [file(`${ROOT}/a.ts`, 2, 0)]), mid, tool('t2', [file(`${ROOT}/b.ts`, 3, 1)])];
    expect(editCounts(items, null)).toEqual({ files: 2, added: 5, removed: 1 });
  });

  it('does not know the counts when the prompt has not been loaded yet or window is trimmed', () => {
    expect(editCounts([tool('t1', [file(`${ROOT}/a.ts`, 1, 0)])], 120)).toBeNull();
    expect(editCounts([tool('t1', [file(`${ROOT}/a.ts`, 1, 0)])], null)).toEqual({ files: 1, added: 1, removed: 0 });
    expect(editCounts([tool('t1', [file(`${ROOT}/a.ts`, 1, 0)])], null, true, false)).toBeNull();
    expect(editCounts([user('u1', '提问'), tool('t1', [file(`${ROOT}/a.ts`, 1, 0)])], null, true, true)).toBeNull();
  });
});

describe('in-line highlights', () => {
  it('marks only the part of a changed line that differs', () => {
    expect(lineMarks([' same', '-const a = 1;', '+const a = 2;', ' tail'])).toEqual([null, [10, 11], [10, 11], null]);
  });

  it('marks nothing when the lines share nothing or the blocks differ in size', () => {
    expect(lineMarks(['-abc', '+xyz'])).toEqual([null, null]);
    expect(lineMarks(['-a1', '-a2', '+a3'])).toEqual([null, null, null]);
  });

  it('marks only the inserted part when text was added inside a line', () => {
    expect(lineMarks(['-foo()', '+foo(bar)'])).toEqual([null, [4, 7]]);
  });
});

describe('asking about a change', () => {
  it('quotes the file, the line and the changed lines', () => {
    expect(hunkQuote('src/app.ts', { oldStart: 3, newStart: 4, lines: [' a', '-b', '+B'] })).toBe('关于 src/app.ts 第 4 行的这处改动：\n```diff\n-b\n+B\n```\n');
  });

  it('keeps the quote short', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `+line ${i}`);
    const quote = hunkQuote('a.ts', { oldStart: null, newStart: null, lines });
    expect(quote.startsWith('关于 a.ts 的这处改动：')).toBe(true);
    expect(quote.split('\n').filter((l) => l.startsWith('+'))).toHaveLength(12);
    expect(quote).toContain('…');
  });
});
