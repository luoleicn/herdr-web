import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  parseClaudeRecords,
  isClaudePromptRecord,
  findClaudeTranscript,
  toolSummary,
} from '../../src/server/transcripts/claude.js';

const records = readFileSync(resolve(import.meta.dirname, '../fixtures/claude/session-basic.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as unknown);

describe('claude transcript', () => {
  it('parses basic session', () => {
    const items = parseClaudeRecords(records);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool']);
    expect(items[0]).toMatchObject({ kind: 'user', text: '把旧的构建产物清掉，重新跑一遍端到端测试' });
    expect(items[1]).toMatchObject({ kind: 'assistant', markdown: '好的。先清理 `dist/`。' });
    expect(items[0]!.ts).toBe(Date.parse('2026-12-05T05:52:01.000Z'));
  });

  it('tool summaries and status', () => {
    const tools = parseClaudeRecords(records).filter((i) => i.kind === 'tool');
    expect(tools[0]).toMatchObject({ id: 'tu1', summary: 'Bash · rm -rf dist', status: 'ok', output: 'done' });
    expect(tools[1]).toMatchObject({ id: 'tu2', summary: 'Read · config.ts', status: 'error', output: 'x' });
    expect(tools[2]).toMatchObject({ id: 'tu3', summary: 'Grep · TODO', status: 'pending', output: null });
  });

  it('truncates long bash summaries', () => {
    expect(toolSummary('Bash', { command: 'x'.repeat(80) })).toBe(`Bash · ${'x'.repeat(60)}…`);
    expect(toolSummary('WebFetch', { url: 'https://docs.example.com/a/b' })).toBe('WebFetch · docs.example.com');
    expect(toolSummary('TodoWrite', {})).toBe('TodoWrite');
  });

  it('stable ids', () => {
    const a = parseClaudeRecords(records).map((i) => i.id);
    const b = parseClaudeRecords(records).map((i) => i.id);
    expect(a).toEqual(b);
    expect(a[0]).toBe('u-1');
    expect(a[1]).toBe('a-3#0');
  });

  it('prompt detection', () => {
    const flags = records.map((r) => isClaudePromptRecord(r));
    expect(flags.filter(Boolean)).toHaveLength(1);
    expect(flags[1]).toBe(true);
  });

  it('finds transcript', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hw-claude-'));
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    writeFileSync(join(root, 'a/x.jsonl'), '');
    writeFileSync(join(root, 'b/sid-123.jsonl'), '');
    expect(await findClaudeTranscript('sid-123', root)).toBe(join(root, 'b/sid-123.jsonl'));
    expect(await findClaudeTranscript('nope', root)).toBeNull();
    expect(await findClaudeTranscript('../evil', root)).toBeNull();
  });
});
