import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseCodexRecords, isCodexPromptRecord, findCodexRollout, findCodexNative, codexToolRefs } from '../../src/server/transcripts/codex.js';

const records = readFileSync(resolve(import.meta.dirname, '../fixtures/codex/rollout-basic.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as unknown);

const DAY = 24 * 3600 * 1000;

function dayDir(root: string, t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const dir = join(root, String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function rollout(dir: string, name: string, meta: object, mtime: number): string {
  const f = join(dir, name);
  writeFileSync(f, JSON.stringify({ type: 'session_meta', payload: { timestamp: new Date(mtime).toISOString(), ...meta } }) + '\n');
  utimesSync(f, mtime / 1000, mtime / 1000);
  return f;
}

function sessions() {
  const now = Date.now();
  const start = now - DAY;
  const root = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const a = rollout(dayDir(root, now), 'rollout-a.jsonl', { cwd: '/w/p', thread_source: 'user' }, now - 1000);
  rollout(dayDir(root, start), 'rollout-b.jsonl', { cwd: '/w/p', thread_source: 'user' }, start + 1000);
  rollout(dayDir(root, now), 'rollout-c.jsonl', { cwd: '/w/p', thread_source: 'subagent' }, now);
  rollout(dayDir(root, now), 'rollout-d.jsonl', { cwd: '/w/other', thread_source: 'user' }, now);
  return { root, a, start, now };
}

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

  it('locate unique', async () => {
    const s = sessions();
    await expect(
      findCodexRollout({ cwd: '/w/p', processStartMs: s.now - 2000, codexPanesInCwd: 1, now: s.now }, s.root),
    ).resolves.toEqual({ status: 'found', path: s.a });
  });

  it('does not spend the header budget on records last modified before launch', async () => {
    const s = sessions();
    const dir = dayDir(s.root, s.now);
    for (let i = 0; i < 70; i++) {
      rollout(dir, `rollout-old-${i}.jsonl`, { cwd: '/w/p', thread_source: 'user' }, s.now - 10_000);
    }
    expect(await findCodexRollout({ cwd: '/w/p', processStartMs: s.now - 2000, codexPanesInCwd: 1, now: s.now }, s.root))
      .toEqual({ status: 'found', path: s.a });
  });

  it('does not choose by recency when two logs match one pane', async () => {
    const s = sessions();
    await expect(findCodexRollout({ cwd: '/w/p', processStartMs: s.start, codexPanesInCwd: 1, now: s.now }, s.root))
      .resolves.toEqual({ status: 'ambiguous' });
  });

  it('resolves a native session ID even when other sessions share its cwd', async () => {
    const s = sessions();
    const id = 'fixture-session';
    const path = rollout(dayDir(s.root, s.now), `rollout-existing-${id}.jsonl`, { id, cwd: '/w/p', thread_source: 'user' }, s.now);
    await expect(findCodexNative(id, s.root, s.now)).resolves.toBe(path);
  });

  it('locate ambiguous', async () => {
    const s = sessions();
    await expect(
      findCodexRollout({ cwd: '/w/p', processStartMs: s.start, codexPanesInCwd: 2, now: s.now }, s.root),
    ).resolves.toEqual({ status: 'ambiguous' });
  });

  it('locate none', async () => {
    const s = sessions();
    await expect(
      findCodexRollout({ cwd: '/nope', processStartMs: s.start, codexPanesInCwd: 1, now: s.now }, s.root),
    ).resolves.toEqual({ status: 'none' });
  });

  it('ignores files older than process', async () => {
    const s = sessions();
    await expect(
      findCodexRollout({ cwd: '/w/p', processStartMs: s.now + 10_000, codexPanesInCwd: 1, now: s.now }, s.root),
    ).resolves.toEqual({ status: 'none' });
  });
});
