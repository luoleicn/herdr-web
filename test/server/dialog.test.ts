import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDialog } from '../../src/server/dialog.js';

const screen = (name: string) => readFileSync(resolve(import.meta.dirname, '../fixtures/screens', name), 'utf8');

describe('parseDialog', () => {
  it('claude bash permission', () => {
    const d = parseDialog(screen('claude-bash.txt'))!;
    expect(d.title).toBe('Do you want to proceed?');
    expect(d.detail.startsWith('rm -rf dist')).toBe(true);
    expect(d.options.map((o) => o.key)).toEqual(['1', '2', '3']);
    expect(d.options.map((o) => o.role)).toEqual(['allow', 'allow_session', 'deny']);
    expect(d.options.map((o) => o.labelZh)).toEqual(['允许', '本会话都允许', '拒绝']);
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

  it('options without a question fall back to the default title', () => {
    const d = parseDialog('  1. Yes\n  2. No\n')!;
    expect(d.title).toBe('需要你确认');
    expect(d.detail).toBe('');
  });
});
