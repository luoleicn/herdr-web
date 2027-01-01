import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDialog, readDialog } from '../../src/server/dialog.js';

const screen = (name: string) => readFileSync(resolve(import.meta.dirname, '../fixtures/screens', name), 'utf8');

describe('parseDialog', () => {
  it('claude bash permission', () => {
    const d = parseDialog(screen('claude-bash.txt'))!;
    expect(d.title).toBe('Do you want to proceed?');
    expect(d.detail.startsWith('rm -rf dist')).toBe(true);
    expect(d.options.map((o) => o.key)).toEqual(['1', '2', '3']);
    expect(d.options.map((o) => o.role)).toEqual(['allow', 'allow_session', 'deny']);
    expect(d.options.map((o) => o.labelZh)).toEqual(['允许', '允许，以后不再问', '拒绝']);
    expect(d.options[2]!.label).toBe('No, and tell Claude what to do differently');
  });

  it('claude edit permission inside a box', () => {
    const d = parseDialog(screen('claude-edit.txt'))!;
    expect(d.title).toBe('Do you want to make this edit to config.ts?');
    expect(d.options.map((o) => o.role)).toEqual(['allow', 'allow_session', 'deny']);
    expect(d.options[1]!.label).toBe('Yes, allow all edits during this session');
    expect(d.detail).toContain('export const port = 8080;');
  });

  it('codex exec approval', () => {
    const d = parseDialog(screen('codex-exec.txt'))!;
    expect(d.title).toBe('Would you like to run the following command?');
    expect(d.detail).toBe('rm -rf dist');
    expect(d.options[0]!.label).toBe('Yes, proceed');
    expect(d.options.map((o) => o.role)).toEqual(['allow', 'allow_session', 'deny']);
  });

  it('calls a grant session-only when the option says so', () => {
    const d = parseDialog(' Do you want to make this edit?\n ❯ 1. Yes\n   2. Yes, allow all edits during this session\n   3. No\n')!;
    expect(d.options[1]).toMatchObject({ role: 'allow_session', labelZh: '本会话都允许' });
  });

  it('generic question', () => {
    const d = parseDialog(screen('question.txt'))!;
    expect(d.title).toBe('用哪个数据库？');
    expect(d.options.map((o) => [o.key, o.label, o.role, o.labelZh])).toEqual([
      ['1', 'Postgres', 'other', null],
      ['2', 'SQLite', 'other', null],
    ]);
  });

  it('garbage', () => {
    expect(parseDialog(screen('garbage.txt'))).toBeNull();
  });

  it('uses last option block', () => {
    const d = parseDialog(screen('question.txt') + '\n● 好，用 SQLite。\n\n' + screen('claude-bash.txt'))!;
    expect(d.options).toHaveLength(3);
    expect(d.options[0]!.role).toBe('allow');
  });

  it('claude question with a preview: options without the preview box', () => {
    const d = parseDialog(screen('question-preview.txt'))!;
    expect(d.title).toBe('The app needs somewhere to keep its records. Which database should it use?');
    expect(d.detail).toBe('☐ Database');
    expect(d.options.map((o) => [o.key, o.label, o.role])).toEqual([
      ['1', 'Postgres (Recommended)', 'other'],
      ['2', 'SQLite', 'other'],
      ['3', 'Plain JSON files', 'other'],
    ]);
  });

  it('reports the focused option and whether a digit only moves the cursor', () => {
    expect(readDialog(screen('question-preview.txt'))).toMatchObject({ focused: '3', digitOnlyFocuses: true });
    expect(readDialog(screen('claude-bash.txt'))).toMatchObject({ focused: '1', digitOnlyFocuses: false });
    expect(readDialog(screen('question.txt'))).toMatchObject({ focused: '1', digitOnlyFocuses: false });
    // 对话里提到同样的提示文字不算：只看画面底部的按键提示
    const mentioned = readDialog('● In that menu, press n to add notes.\n\n' + screen('claude-bash.txt'))!;
    expect(mentioned.digitOnlyFocuses).toBe(false);
    expect(mentioned.dialog).toEqual(parseDialog(screen('claude-bash.txt')));
  });

  it('marks the typed-answer option of a Claude question', () => {
    const d = parseDialog(' Which database should the app use?\n ❯ 1. Postgres\n   2. SQLite\n   3. Type something.\n')!;
    expect(d.options.map((o) => [o.key, o.role, o.labelZh])).toEqual([
      ['1', 'other', null],
      ['2', 'other', null],
      ['3', 'input', '自己输入回答'],
    ]);
  });

  it('claude plain question: descriptions stay with their option and the typed-answer option is marked', () => {
    const r = readDialog(screen('question-plain.txt'))!;
    expect(r.dialog.title).toBe('Which color do you want?');
    expect(r.dialog.detail).toBe('☐ Color');
    expect(r.dialog.options.map((o) => [o.key, o.label, o.role])).toEqual([
      ['1', 'Red Choose red', 'other'],
      ['2', 'Blue Choose blue', 'other'],
      ['3', 'Type something.', 'input'],
      ['4', 'Chat about this', 'other'],
    ]);
    expect(r.dialog.multiSelect).toBeUndefined();
    expect(r).toMatchObject({ focused: '1', submitFocused: false, digitOnlyFocuses: false });
  });

  const multi = screen('question-multi.txt');
  const ticked = multi.replace('[ ] Apple', '[✔] Apple').replace('☐ Fruit', '☒ Fruit');
  const onSubmit = ticked.replace('❯ 1.', '  1.').replace('     Submit', '❯    Submit');

  it('claude multi-select question: checkboxes, the Submit row and a header that does not change when ticking', () => {
    const r = readDialog(multi)!;
    expect(r.dialog.multiSelect).toBe(true);
    expect(r.dialog.title).toBe('Which fruits do you want?');
    expect(r.dialog.options.map((o) => [o.key, o.label, o.role, o.checked])).toEqual([
      ['1', 'Apple Choose apple', 'other', false],
      ['2', 'Pear Choose pear', 'other', false],
      ['3', 'Type something', 'input', false],
      ['4', 'Chat about this', 'other', undefined],
    ]);
    expect(r).toMatchObject({ focused: '1', submitFocused: false });
    const t = readDialog(ticked)!;
    expect(t.dialog.detail).toBe(r.dialog.detail);
    expect(t.dialog.options[0]).toMatchObject({ label: 'Apple Choose apple', checked: true });
    expect(readDialog(onSubmit)).toMatchObject({ focused: null, submitFocused: true });
  });

  it('the review step of a question form is an ordinary choice', () => {
    const d = parseDialog(screen('question-review.txt'))!;
    expect(d.options.map((o) => [o.key, o.label])).toEqual([['1', 'Submit answers'], ['2', 'Cancel']]);
    expect(d.multiSelect).toBeUndefined();
  });

  it('options without a question fall back to the default title', () => {
    const d = parseDialog('  1. Yes\n  2. No\n')!;
    expect(d.title).toBe('需要你确认');
    expect(d.detail).toBe('');
  });

  it('ignores 0. lines and detects Submit focused below the last option', () => {
    const withZero = parseDialog('Proceed?\n  1. Yes\n  2. No\n  0. unrelated\n')!;
    expect(withZero.options.map((o) => o.key)).toEqual(['1', '2']);
    const afterLast = readDialog('Pick fruits?\n  1. [✔] Apple\n  2. [ ] Pear\n❯    Submit\n')!;
    expect(afterLast.dialog.multiSelect).toBe(true);
    expect(afterLast.submitFocused).toBe(true);
  });
});
