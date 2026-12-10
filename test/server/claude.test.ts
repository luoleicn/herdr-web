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

  it('shows an edit as its diff instead of the raw input', () => {
    const use = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/repo/my-project/src/app.ts', old_string: 'a', new_string: 'b' } },
    ] } };
    const result = { type: 'user', uuid: 'u1', toolUseResult: {
      filePath: '/repo/my-project/src/app.ts', oldString: 'a', newString: 'b', structuredPatch: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1, lines: ['-a', '+b'] }],
    }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'The file has been updated.' }] } };
    const [tool] = parseClaudeRecords([use, result]);
    expect(tool).toMatchObject({ kind: 'tool', summary: 'Edit · app.ts', status: 'ok', input: '', diff: [
      { path: '/repo/my-project/src/app.ts', op: 'edit', added: 1, removed: 1, hunks: [{ oldStart: 4, newStart: 4, lines: ['-a', '+b'] }] },
    ] });
  });

  it('keeps the raw input when a result record answers several calls at once', () => {
    const use = { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/repo/my-project/a.ts' } },
      { type: 'tool_use', id: 'e2', name: 'Edit', input: { file_path: '/repo/my-project/b.ts' } },
    ] } };
    const result = { type: 'user', uuid: 'u1', toolUseResult: { filePath: '/repo/my-project/a.ts', structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['+x'] }] },
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'e1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'e2', content: 'ok' },
      ] } };
    const tools = parseClaudeRecords([use, result]);
    expect(tools.every((t) => t.kind === 'tool' && !t.diff && t.input.includes('file_path'))).toBe(true);
  });

  it('marks a compact summary instead of showing it as a prompt', () => {
    const rec = {
      type: 'user', uuid: 'u-compact', timestamp: '2026-12-05T08:00:00.000Z', isSidechain: false,
      isCompactSummary: true, isVisibleInTranscriptOnly: true,
      message: { role: 'user', content: '合成摘要：之前做了这些事。' },
    };
    expect(parseClaudeRecords([rec])).toEqual([
      { kind: 'compact', id: 'u-compact', ts: Date.parse('2026-12-05T08:00:00.000Z'), text: '合成摘要：之前做了这些事。' },
    ]);
  });
});
