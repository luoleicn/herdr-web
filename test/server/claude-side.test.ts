import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mainInputIs, screenSide, type ScreenSide } from '../../src/server/agents/claude-side.js';
import { parseActivity } from '../../src/server/activity.js';
import { parseDialog } from '../../src/server/dialog.js';
import { readSideChats, showSide } from '../../src/server/transcripts/claude-side.js';
import { hidden, prompt, reply } from '../helpers/claudeGen.js';

const screen = (name: string) => readFileSync(resolve(import.meta.dirname, `../fixtures/screens/claude-side-${name}.txt`), 'utf8');

describe('Claude side chat on screen', () => {
  it('reads the right-hand column and tells that part of the answer is off screen', () => {
    const side = screenSide(screen('column'))!;
    expect(side).toMatchObject({ layout: 'column', tabs: false, focused: false, answering: false, empty: true, cut: true });
    expect(side.entries).toHaveLength(1);
    // 按宽度折的行接回一段，工具调用不算回答
    expect(side.entries[0]!.question).toBe('读取当前目录的 note.txt，说说里面写了什么，然后用中文写一篇 600 字的短文，分 8 段，带一个 3 行的表格和一个列表。');
    expect(side.entries[0]!.answer).toMatch(/^note\.txt 的内容\n/);
    expect(side.entries[0]!.answer).not.toContain('Read(');
    expect(side.entries[0]!.answer).not.toMatch(/more|│/);
  });

  it('knows when several side chats are open and which one has the keyboard', () => {
    const side = screenSide(screen('tabs'))!;
    expect(side).toMatchObject({ layout: 'column', tabs: true, focused: true, answering: false, empty: true, cut: false });
    expect(side.entries).toEqual([{
      question: 'Which word did I ask you to remember? One word.',
      answer: expect.stringMatching(/^I don't see a word .* look for it in the memory folder\.$/),
    }]);
  });

  it('reads the box above the prompt and the old overlay', () => {
    expect(screenSide(screen('box'))).toEqual({
      layout: 'box', tabs: false, focused: true, answering: true, empty: true, cut: false,
      entries: [{ question: '用一句话解释什么是潮汐。', answer: null }],
    });
    expect(screenSide(screen('overlay'))).toEqual({
      layout: 'overlay', tabs: false, focused: true, answering: false, empty: true, cut: false,
      entries: [{ question: '上一个问题问的是什么？一句话。', answer: '上一个问题是请你用中文写一篇300字、分三段的潮汐介绍。' }],
    });
  });

  it('sees no side chat on other screens, including one quoted in the chat', () => {
    expect(screenSide(screen('none'))).toBeNull();
    expect(screenSide('')).toBeNull();
    const quoted = screen('box').split('\n').map((line) => `  ${line}`).join('\n');
    expect(screenSide(`${quoted}\n${screen('none')}`)).toBeNull();
    for (const name of ['claude-bash', 'claude-edit', 'codex-exec', 'question', 'question-preview', 'garbage']) {
      expect(screenSide(readFileSync(resolve(import.meta.dirname, `../fixtures/screens/${name}.txt`), 'utf8'))).toBeNull();
    }
  });

  it('keeps the side column out of the approval card and the working status', () => {
    const dialog = parseDialog(screen('dialog'))!;
    expect(dialog.title).toBe('Do you want to proceed?');
    expect(dialog.detail).toContain('rm made-by-test.txt');
    expect(dialog.options.map((o) => o.label)).toEqual([
      'Yes', 'Yes, and always allow access to /home/user/demo from this project',
      'Yes, and switch to auto mode · auto mode handles these prompts for you', 'No',
    ]);
    expect(JSON.stringify(dialog)).not.toMatch(/side question|│/);
    expect(parseActivity(screen('working'))).toEqual({ elapsedSec: 2, tokens: '38' });
  });

  it('only accepts a prompt that holds nothing but the command', () => {
    const input = (text: string) => `● READY\n\n────────\n❯\u00a0${text}\n────────\n  Haiku 5.5`;
    expect(mainInputIs(input('/btw  [question]'), '/btw')).toBe(true);
    expect(mainInputIs(input('/btw '), '/btw')).toBe(true);
    expect(mainInputIs(input('unsent draft/btw '), '/btw')).toBe(false);
    expect(mainInputIs(input(''), '/btw')).toBe(false);
    expect(mainInputIs('❯ /btw', '/btw')).toBe(false);
  });
});

const row = (id: string, value?: Array<{ question: string; answer?: string | null }>, extra: object = {}) => JSON.stringify({
  type: 'system', subtype: 'informational', isSidechain: false,
  pluginRow: { plugin: 'cc-plugin-btw', name: 'state:kept', data: { key: 'chat', id, ...(value ? { value: value.map((v) => ({ calls: [], ...v })) } : {}), ...extra } },
});
const file = (...lines: string[]) => {
  const path = join(mkdtempSync(join(tmpdir(), 'hw-side-')), 'sess.jsonl');
  writeFileSync(path, lines.map((line) => `${line}\n`).join(''));
  return path;
};
const A = { question: 'A?', answer: '**a**' };
const B = { question: 'B?', answer: 'b' };

describe('Claude side chats in the transcript', () => {
  it('lists open side chats, the most recently used first, each with its latest content', async () => {
    const path = file(prompt('hi'), row('btw-1', [A]), row('btw-2', [B]), reply('ok'), row('btw-1', [A, { question: 'A2?', answer: null }]), row('btw-3', [B]), row('btw-3'));
    expect(await readSideChats(path)).toEqual([[A, { question: 'A2?', answer: null }], [B]]);
  });

  it('ignores rewound copies, other plugins and text that merely mentions the marker', async () => {
    const other = row('btw-9', [B]).replace('state:kept', 'state:other');
    const path = file(row('btw-1', [A]), row('btw-2', [B], { isBase: true }), other, prompt('"cc-plugin-btw"'), row('btw-4', [B]).slice(0, -5));
    expect(await readSideChats(path)).toEqual([[A]]);
  });

  it('picks up later rows, closing, and a row still being written', async () => {
    const path = file(row('btw-1', [A]), row('btw-2', [B]));
    expect(await readSideChats(path)).toEqual([[B], [A]]);
    const next = `${row('btw-1', [A, B])}\n`;
    appendFileSync(path, next.slice(0, 60));
    expect(await readSideChats(path)).toEqual([[B], [A]]);
    appendFileSync(path, next.slice(60));
    expect(await readSideChats(path)).toEqual([[A, B], [B]]);
    appendFileSync(path, `${row('btw-1')}\n`);
    expect(await readSideChats(path)).toEqual([[B]]);
  });

  it('finds a row that spans read windows and limits what it returns', async () => {
    const long = { question: 'long?', answer: 'x'.repeat(30_000) };
    const path = file(row('btw-1', [A]), hidden(1_200_000), row('btw-2', [{ question: 'pad', answer: 'y'.repeat(1_500_000) }, long]), hidden(900_000));
    const chats = await readSideChats(path);
    expect(chats).toHaveLength(2);
    expect(chats[0]!.map((e) => e.answer!.length)).toEqual([20_001, 20_001]);
    expect(chats[1]).toEqual([A]);
  });
});

describe('which side chat the phone shows', () => {
  const on = (entries: ScreenSide['entries'], p: Partial<ScreenSide> = {}): ScreenSide =>
    ({ layout: 'column', tabs: false, focused: false, answering: false, empty: true, cut: false, entries, ...p });

  it('prefers the full text from the transcript', () => {
    expect(showSide([[A, B]], on([{ question: 'B?', answer: 'b (cut)' }], { cut: true }))).toEqual({ entries: [A, B], answering: false, cut: false });
    expect(showSide([[A]], null)).toEqual({ entries: [A], answering: false, cut: false });
  });

  it('adds what the screen has beyond the transcript', () => {
    const shown = showSide([[A]], on([{ question: 'A?', answer: 'a' }, { question: 'B?', answer: null }], { answering: true }));
    expect(shown).toEqual({ entries: [A, { question: 'B?', answer: null, live: true }], answering: true, cut: false });
  });

  it('does not take a repeated question for the recorded one while it is being answered', () => {
    const asking = on([{ question: 'A?', answer: 'a' }, { question: 'A?', answer: null }], { answering: true });
    expect(showSide([[A]], asking)).toMatchObject({ entries: [A, { question: 'A?', answer: null, live: true }], answering: true });
  });

  it('shows the latest side chat when another one was left visible on the computer', () => {
    expect(showSide([[B], [A]], on([{ question: 'A?', answer: 'a' }], { tabs: true })).entries).toEqual([B]);
    // 屏幕上是刚在电脑上新开的那个
    expect(showSide([[B], [A]], on([{ question: 'C?', answer: null }], { tabs: true, answering: true }))).toMatchObject({ entries: [{ question: 'C?', live: true }], answering: true });
  });

  it('waits for a question just sent from the phone, and keeps an overlay answer after it closes', () => {
    const asked = { question: 'C?', fresh: false };
    expect(showSide([[A]], null, { asked })).toEqual({ entries: [A, { question: 'C?', answer: null, live: true }], answering: true, cut: false });
    expect(showSide([[A]], null, { asked: { ...asked, fresh: true } }).entries).toHaveLength(1);
    expect(showSide([[A]], null, { asked: { ...asked, answer: 'c' } })).toMatchObject({ entries: [A, { question: 'C?', answer: 'c' }], answering: false });
    // 前面的问答滚出了屏幕，用记录里的补上
    expect(showSide([[A, B]], on([{ question: 'C?', answer: 'c' }]), { asked }).entries.map((e) => e.question)).toEqual(['A?', 'B?', 'C?']);
    // 进了记录就不再等
    expect(showSide([[A, { question: 'C?', answer: 'c' }]], null, { asked })).toMatchObject({ answering: false });
  });
});
