import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORMATS, readPage } from '../../src/server/transcripts/paging.js';
import { readToolDetails } from '../../src/server/transcripts/tool-details.js';
import { edit, prompt, reply, toolResult, toolUse, turns } from '../helpers/claudeGen.js';

function fixture(lines: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'hw-tool-'));
  const path = join(root, 'sample.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return { path, root };
}

const large = '合成结果'.repeat(600);
const codex = (payload: object) => JSON.stringify({ type: 'response_item', payload });

describe('tool details', () => {
  it.each([
    ['claude', [toolUse('abc', 'ls'), toolResult('abc', large)]],
    ['codex', [
      codex({ type: 'function_call', name: 'exec_command', call_id: 'abc', arguments: '{"cmd":"ls"}' }),
      codex({ type: 'function_call_output', call_id: 'abc', output: large }),
    ]],
    ['agy', [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'list', args: {} }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'TOOL_RESULT', status: 'DONE', content: large }),
    ]],
  ] as const)('round-trips a %s result and rejects stale locators', async (format, lines) => {
    const source = fixture([...lines]);
    const tools = { format, paneId: 'w1:p1', cwd: '/repo' };
    const before = await readPage(source, FORMATS[format], {});
    const page = await readPage(source, FORMATS[format], { tools });
    expect(JSON.stringify(page).length).toBeLessThan(JSON.stringify(before).length / 2);
    const row = page.items.find((i) => i.kind === 'tool')!;
    expect(row.detailToken).toBeTruthy();
    const token = row.detailToken!;
    expect(await readToolDetails(source, tools, token)).toMatchObject({ output: large });
    expect(await readToolDetails(source, { ...tools, cwd: '/other' }, token)).toBeNull();
    expect(await readToolDetails(source, tools, '0' + token)).toBeNull();
    renameSync(source.path, source.path + '.old');
    writeFileSync(source.path, lines.join('\n') + '\n');
    expect(await readToolDetails(source, tools, token)).toBeNull();
  });

  it('keeps diff metadata for edit counts, but reads the patch only on expansion', async () => {
    const lines = Array.from({ length: 80 }, (_, i) => '+a synthetic change ' + i);
    const source = fixture([prompt('edit'), ...edit('test-edit', '/sample/demo.ts', lines), reply('done')]);
    const tools = { format: 'claude' as const, paneId: 'p', cwd: '/sample' };
    const page = await readPage(source, FORMATS.claude, { tools });
    const row = page.items.find((i) => i.kind === 'tool')!;
    expect(row.diff).toMatchObject([{ path: '/sample/demo.ts', added: 80, removed: 0, hunks: [] }]);
    expect(JSON.stringify(page)).not.toContain('a synthetic change');
    const detail = await readToolDetails(source, tools, row.detailToken!);
    expect(detail?.diff?.[0]?.hunks[0]?.lines).toEqual(lines);
  });

  it('keeps the same page and cursor when loading history, including multiple tool blocks per line', async () => {
    const call = JSON.parse(toolUse('a', 'ls'));
    call.message.content.push(JSON.parse(toolUse('b', 'pwd')).message.content[0]);
    const results = JSON.parse(toolResult('a', large));
    results.message.content.push(JSON.parse(toolResult('b', large + 'second')).message.content[0]);
    const source = fixture([JSON.stringify(call), JSON.stringify(results)]);
    appendFileSync(source.path, turns(15));
    const tools = { format: 'claude' as const, paneId: 'p', cwd: '/demo' };
    const first = await readPage(source, FORMATS.claude, { tools });
    const opts = { before: first.before!, transcriptId: first.transcriptId };
    const page = await readPage(source, FORMATS.claude, { ...opts, tools });
    const original = await readPage(source, FORMATS.claude, opts);
    expect(page.before).toEqual(original.before);
    expect(page.end).toEqual(original.end);
    expect(page.items).toHaveLength(2);
    for (const item of page.items) {
      if (item.kind !== 'tool') throw new Error('expected tool');
      expect((await readToolDetails(source, tools, item.detailToken!))?.output).toBe(item.id === 'a' ? large : large + 'second');
    }
  });
});
