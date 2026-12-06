import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCodexRecords, isCodexPromptRecord, codexToolRefs, findCodexThread, resetCodexStateWarning } from '../../src/server/transcripts/codex.js';

const records = readFileSync(resolve(import.meta.dirname, '../fixtures/codex/rollout-basic.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as unknown);

describe('codex transcript', () => {
  it('parses basic rollout', () => {
    const items = parseCodexRecords(records);
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
    expect(items[0]).toMatchObject({ kind: 'user', text: '补充 API 文档', id: 'm-u1' });
    const tools = items.filter((i) => i.kind === 'tool');
    expect(tools[0]).toMatchObject({ id: 'call_1', status: 'ok', output: 'api.md', summary: 'exec_command · ls docs' });
    expect(tools[1]).toMatchObject({ id: 'call_2', status: 'ok', output: 'Success', summary: 'apply_patch' });
    expect(items[4]).toMatchObject({ kind: 'assistant', markdown: '文档已更新，见 docs/api.md' });
  });

  it('skips wrappers', () => {
    const texts = parseCodexRecords(records).flatMap((i) => (i.kind === 'user' ? [i.text] : []));
    expect(texts.some((t) => t.startsWith('<environment_context>'))).toBe(false);
  });

  it('prompt detection', () => {
    const idx = records.map((r, i) => (isCodexPromptRecord(r) ? i : -1)).filter((i) => i >= 0);
    expect(idx).toEqual([3]);
  });

  it('locates function and custom tool boundaries', () => {
    const refs = (type: string) => codexToolRefs({ type: 'response_item', payload: { type, call_id: 'c1' } });
    for (const type of ['function_call', 'custom_tool_call']) expect(refs(type)).toEqual({ calls: ['c1'], results: [] });
    for (const type of ['function_call_output', 'custom_tool_call_output']) expect(refs(type)).toEqual({ calls: [], results: ['c1'] });
    expect(refs('message')).toEqual({ calls: [], results: [] });
  });

  it('warns once when the Codex state database cannot be read', async () => {
    const root = join(mkdtempSync(join(tmpdir(), 'hw-nostate-')), 'sessions');
    mkdirSync(root);
    writeFileSync(join(root, '..', 'state_7.sqlite'), 'not a database');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      resetCodexStateWarning();
      const id = '0190aaaa-bbbb-7ccc-8ddd-000000000001';
      expect(await findCodexThread(id, '/w/p', root)).toEqual({ status: 'ambiguous' });
      expect(await findCodexThread(id, '/w/p', root)).toEqual({ status: 'ambiguous' });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
