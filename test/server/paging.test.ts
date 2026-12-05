import { describe, it, expect } from 'vitest';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORMATS, readPage, readLatestTurn, lastAssistantLine } from '../../src/server/transcripts/paging.js';
import { prompt, reply, toolUse, toolResult, turns } from '../helpers/claudeGen.js';
import type { ChatItem } from '../../src/shared/types.js';

const fmt = FORMATS.claude;

function file(content: string): string {
  const f = join(mkdtempSync(join(tmpdir(), 'hw-page-')), 't.jsonl');
  writeFileSync(f, content);
  return f;
}

describe('transcript paging', () => {
  it('first page from end', async () => {
    const f = file(turns(100));
    const page = await readPage(f, fmt, {});
    expect(page.mode).toBe('chat');
    expect(page.items[0]!.kind).toBe('user');
    expect(page.items.length).toBeGreaterThanOrEqual(30);
    const last = page.items.at(-1)!;
    expect(last).toMatchObject({ kind: 'assistant', markdown: '回答 100' });
    expect(page.before).toBeGreaterThan(0);
  });

  it('paging continues', async () => {
    const f = file(turns(100));
    const all: ChatItem[] = [];
    let before: number | null | undefined = undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = await readPage(f, fmt, before === undefined ? {} : { before: before as number });
      all.unshift(...page.items);
      before = page.before;
      if (before === null) break;
    }
    expect(before).toBeNull();
    expect(all).toHaveLength(200);
    expect(new Set(all.map((i) => i.id)).size).toBe(200);
    expect(all[0]).toMatchObject({ kind: 'user', text: '问题 1' });
  });

  it('ignores partial trailing line', async () => {
    const f = file(turns(10));
    const before = await readPage(f, fmt, {});
    appendFileSync(f, '{"type":"assistant","uuid":"half');
    const after = await readPage(f, fmt, {});
    expect(after.items).toEqual(before.items);
  });

  it('tool pair stays together', async () => {
    const lines = [prompt('跑一下'), toolUse('tp1', 'npm test')];
    for (let i = 0; i < 40; i++) lines.push(reply(`进度 ${i}`));
    lines.push(toolResult('tp1', 'all passed'), prompt('下一个'), reply('好'));
    const f = file(lines.join('\n') + '\n');
    let before: number | null | undefined = undefined;
    let tool: ChatItem | undefined;
    for (let guard = 0; guard < 20 && before !== null; guard++) {
      const page = await readPage(f, fmt, before === undefined ? { minItems: 3 } : { before: before as number, minItems: 3 });
      tool ??= page.items.find((i) => i.id === 'tp1');
      before = page.before;
    }
    expect(tool).toMatchObject({ kind: 'tool', status: 'ok', output: 'all passed' });
  });

  it('latest turn upsert', async () => {
    const f = file(turns(3) + prompt('清理') + '\n' + toolUse('tl1', 'rm -rf dist') + '\n');
    const first = await readLatestTurn(f, fmt);
    expect(first.items[0]).toMatchObject({ kind: 'user', text: '清理' });
    expect(first.items.find((i) => i.id === 'tl1')).toMatchObject({ status: 'pending' });
    appendFileSync(f, toolResult('tl1', 'ok') + '\n');
    const second = await readLatestTurn(f, fmt);
    expect(second.items.find((i) => i.id === 'tl1')).toMatchObject({ status: 'ok', output: 'ok' });
    expect(second.size).toBeGreaterThan(first.size);
  });

  it('last assistant line', async () => {
    const f = file(turns(2) + prompt('总结') + '\n' + reply('## 结论\n\n**测试** 全部通过，见 [报告](https://example.com/r)') + '\n');
    expect(await lastAssistantLine(f, fmt)).toBe('结论');
    const g = file(turns(1) + reply('- **214** 个测试全部通过，见 [报告](https://example.com/r)') + '\n');
    expect(await lastAssistantLine(g, fmt)).toBe('214 个测试全部通过，见 报告');
  });
});
