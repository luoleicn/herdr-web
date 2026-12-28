import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { parseAgyRecords, agyToolSummary } from '../../src/server/transcripts/agy.js';
import { FORMATS, readPage, readSince } from '../../src/server/transcripts/paging.js';
import { agyLog, agyReply } from '../helpers/agyGen.js';

const user = JSON.stringify({
  step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT',
  content: '<USER_REQUEST>检查合成文件</USER_REQUEST>\n<ADDITIONAL_METADATA>仅供模型使用</ADDITIONAL_METADATA>',
});
const planner = JSON.stringify({
  step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:00Z',
  content: '我会检查两个文件。', thinking: '内部推理',
  tool_calls: [
    { name: 'read_file', args: { path: '"/fixture/one.txt"' } },
    { name: 'read_file', args: { path: '/fixture/two.txt' } },
  ],
});
const first = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '合成文件内容' });
const second = JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: '合成读取错误' });

describe('AGY tool rows', () => {
  it('says what each tool does', () => {
    const cut = '"npm test -- --run \\"a b\\" and then so';
    expect(agyToolSummary('run_command', { CommandLine: '"npm test"', toolSummary: '"Run the unit tests"' })).toBe('run_command · Run the unit tests');
    expect(agyToolSummary('run_command', { CommandLine: '"npm test\\nsecond"' })).toBe('run_command · npm test');
    expect(agyToolSummary('run_command', { CommandLine: cut })).toBe('run_command · npm test -- --run "a b" and then so');
    expect(agyToolSummary('run_command', { CommandLine: cut + '\\' })).toContain('run_command · npm test -- --run');
    expect(agyToolSummary('read_file', { Path: '"/repo/src/app.ts"', StartLine: '1' })).toBe('read_file · app.ts');
    expect(agyToolSummary('search_web', { query: '"合成关键词"' })).toBe('search_web · 合成关键词');
    expect(agyToolSummary('manage_task', { Action: '"status"', TaskId: '"x"' })).toBe('manage_task · status');
    expect(agyToolSummary('update_steps', { steps: '[]' })).toBe('update_steps');
    expect(agyToolSummary('run_command', null)).toBe('run_command');
  });
});

describe('AGY transcript', () => {
  it('keeps a tool batch together and updates its rows when results arrive', async () => {
    const root = mkdtempSync(`${tmpdir()}/hw-agy-`);
    try {
      const file = agyLog(root, 'fixture', user, planner, first);
      const page = await readPage(file, FORMATS.agy, {});
      expect(page.items).toMatchObject([
        { kind: 'user', text: '检查合成文件' },
        { kind: 'assistant', markdown: '我会检查两个文件。', ts: Date.UTC(2026, 0, 1) },
        { kind: 'tool', id: 'agy-tool-2', status: 'ok', output: '合成文件内容' },
        { kind: 'tool', id: 'agy-tool-3', status: 'pending', output: null },
      ]);
      expect(JSON.stringify(page.items)).not.toContain('内部推理');
      expect(page.items[2]).toHaveProperty('input', '{\n  "path": "/fixture/one.txt"\n}');

      appendFileSync(file, second + '\n' + agyReply(4, '检查完毕。') + '\n');
      expect(await readSince(file, FORMATS.agy, page.end, page.transcriptId)).toMatchObject({ reset: false, items: [
        { kind: 'tool', id: 'agy-tool-3', status: 'error', output: '合成读取错误' },
        { kind: 'assistant', markdown: '检查完毕。' },
      ] });

      // 打开对话时从这一轮的提问开始；分页本身用更早一页的读法检查。
      expect((await readPage(file, FORMATS.agy, { minItems: 2 })).items[0]).toMatchObject({ kind: 'user', text: '检查合成文件' });
      const newest = await readPage(file, FORMATS.agy, { minItems: 2, before: statSync(file).size });
      expect(newest.items).toMatchObject([{ kind: 'assistant', markdown: '检查完毕。' }]);
      const older = await readPage(file, FORMATS.agy, { before: newest.before!, transcriptId: newest.transcriptId });
      expect(older.items.map((item) => item.id)).toEqual(page.items.map((item) => item.id));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('merges repeated unpaired tool result rows for the same step in place', () => {
    const items = parseAgyRecords([
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: '' },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '合成输出' },
    ], undefined, true);
    expect(items).toEqual([
      {
        kind: 'tool', id: 'agy-tool-5', ts: null, name: 'tool', summary: '工具结果',
        status: 'ok', input: '', output: '合成输出', resultOnly: true,
      },
    ]);
  });
});
