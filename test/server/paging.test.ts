import { describe, it, expect } from 'vitest';
import { appendFileSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORMATS, readPage, readSince, lastAssistantLine, lastActionLine } from '../../src/server/transcripts/paging.js';
import { hidden, prompt, reply, toolUse, toolResult, turns } from '../helpers/claudeGen.js';
import type { ChatItem } from '../../src/shared/types.js';

const fmt = FORMATS.claude;

function file(content: string): string {
  const f = join(mkdtempSync(join(tmpdir(), 'hw-page-')), 't.jsonl');
  writeFileSync(f, content);
  return f;
}

const lines = (...records: string[]) => file(records.join('\n') + '\n');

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

  it('measures a repeated candidate suffix only once per request', async () => {
    const f = file(turns(100, 'x'.repeat(1000)));
    const seen = new Map<number, number>();
    const counted: typeof fmt = {
      ...fmt,
      parse(records, offsets, ...rest) {
        const start = offsets?.[0];
        if (start !== undefined) seen.set(start, (seen.get(start) ?? 0) + 1);
        return fmt.parse(records, offsets, ...rest);
      },
    };
    const first = await readPage(f, counted, {});
    // 最终选中的后缀还会再解析一次，以附加图片和附件。
    expect([...seen].filter(([, n]) => n > 1)).toEqual([[first.before, 2]]);
    appendFileSync(f, reply('最新回复') + '\n');
    expect((await readPage(f, counted, {})).items.at(-1)).toMatchObject({ markdown: '最新回复' });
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
    const line = reply('跨写入的回复');
    appendFileSync(f, line.slice(0, 30));
    const after = await readPage(f, fmt, {});
    expect(after.items).toEqual(before.items);
    expect(after.end).toBe(before.end);
    appendFileSync(f, line.slice(30) + '\n');
    expect(await readSince(f, fmt, after.end)).toEqual({
      reset: false, items: [expect.objectContaining({ markdown: '跨写入的回复' })], end: statSync(f).size,
    });
  });

  it('does not reset while an oversized trailing line is still being written', async () => {
    const f = file(turns(1));
    const { end } = await readPage(f, fmt, {});
    appendFileSync(f, reply('x'.repeat(1024 * 1024)));
    expect(await readSince(f, fmt, end)).toEqual({ reset: false, items: [], end });
    appendFileSync(f, '\n');
    expect(await readSince(f, fmt, end)).toEqual({ reset: true });
  });

  it('tool pair stays together', async () => {
    const lines = [prompt('跑一下'), toolUse('tp1', 'npm test'), toolUse('tp2', 'pwd'), toolResult('tp1', 'all passed')];
    for (let i = 0; i < 40; i++) lines.push(reply(`进度 ${i}`));
    lines.push(toolResult('tp2', '/repo/test'), prompt('下一个'), reply('好'));
    const f = file(lines.join('\n') + '\n');
    let before: number | null | undefined = undefined;
    const tools: ChatItem[] = [];
    for (let guard = 0; guard < 20 && before !== null; guard++) {
      const page = await readPage(f, fmt, before === undefined ? { minItems: 3 } : { before: before as number, minItems: 3 });
      tools.push(...page.items.filter((i) => i.kind === 'tool'));
      before = page.before;
    }
    expect(tools).toMatchObject([{ id: 'tp1', status: 'ok', output: 'all passed' }, { id: 'tp2', status: 'ok', output: '/repo/test' }]);
  });

  it('paginates a long single turn', async () => {
    const lines = [prompt('重构')];
    for (let i = 0; i < 160; i++) lines.push(toolUse(`t${i}`, 'ls'), toolResult(`t${i}`, 'x'.repeat(4000)));
    const f = file(lines.join('\n') + '\n');
    let before: number | undefined;
    const items: ChatItem[] = [];
    do {
      const page = await readPage(f, fmt, { before });
      expect(page.items.length).toBeLessThanOrEqual(30);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(256 * 1024);
      expect(page.before === null || page.before < (before ?? page.end)).toBe(true);
      items.unshift(...page.items);
      before = page.before ?? undefined;
    } while (before !== undefined);
    expect(new Set(items.map((i) => i.id)).size).toBe(161);
    expect(items.filter((i) => i.kind === 'tool').every((i) => i.status === 'ok')).toBe(true);
  });

  it('stops at the byte target even when fewer items fit', async () => {
    const f = file([prompt('问题'), ...Array.from({ length: 20 }, () => reply('x'.repeat(40 * 1024)))].join('\n') + '\n');
    const page = await readPage(f, fmt, {});
    expect(page.items).toHaveLength(6);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(256 * 1024);
    expect(page.before).not.toBeNull();
  });

  it('keeps a pending call with the newest page while within the lookback', async () => {
    const f = file([prompt('问题'), toolUse('pending', 'ls'), ...Array.from({ length: 40 }, () => reply('继续'))].join('\n') + '\n');
    const page = await readPage(f, fmt, {});
    expect(page.items[0]).toMatchObject({ kind: 'user', text: '问题' });
    expect(page.items.find((i) => i.id === 'pending')).toMatchObject({ status: 'pending' });
  });

  it('sends only new and changed items after a position', async () => {
    const f = file(turns(3) + prompt('清理') + '\n' + toolUse('tl1', 'rm -rf dist') + '\n');
    const first = await readPage(f, fmt, {});
    expect(first.items.find((i) => i.id === 'tl1')).toMatchObject({ status: 'pending' });
    appendFileSync(f, [toolResult('tl1', 'ok'), reply('完成')].join('\n') + '\n');
    expect(await readSince(f, fmt, first.end)).toEqual({
      reset: false,
      end: statSync(f).size,
      items: [expect.objectContaining({ id: 'tl1', status: 'ok', output: 'ok' }), expect.objectContaining({ markdown: '完成' })],
    });
  });

  it('keeps Codex message IDs stable across page and delta boundaries', async () => {
    const codex = FORMATS.codex;
    const line = (text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text }] } }) + '\n';
    const f = file(line('第一条') + line('第二条'));
    const first = await readPage(f, codex, { minItems: 1 });
    const older = await readPage(f, codex, { before: first.before!, minItems: 1 });
    appendFileSync(f, line('第三条'));
    const delta = await readSince(f, codex, first.end);
    expect(delta).toMatchObject({ reset: false, items: [expect.objectContaining({ markdown: '第三条' })] });
    if (delta.reset) throw new Error('Unexpected reset');
    expect(new Set([...older.items, ...first.items, ...delta.items].map((i) => i.id)).size).toBe(3);
  });

  it('resets after truncation, a large gap or a tool result beyond the lookback', async () => {
    const f = file(turns(1));
    const { end } = await readPage(f, fmt, {});
    expect(await readSince(f, fmt, end + 1)).toEqual({ reset: true });
    appendFileSync(f, turns(300, 'x'.repeat(4000)));
    expect(await readSince(f, fmt, end)).toEqual({ reset: true });

    const long = file(toolUse('old', 'ls') + '\n' + reply('x'.repeat(2 * 1024 * 1024)) + '\n');
    const after = statSync(long).size;
    appendFileSync(long, toolResult('old', 'ok') + '\n');
    expect(await readSince(long, fmt, after)).toEqual({ reset: true });
    // 打开对话时读得更远，能看到整次调用和回复的节选。
    expect((await readPage(long, fmt, {})).items).toEqual([
      expect.objectContaining({ id: 'old', status: 'ok', output: 'ok' }),
      expect.objectContaining({ kind: 'assistant', excerpt: true }),
    ]);
    // 更早的一页最多读 8 MiB：再长的记录分几页越过去。
    const huge = file(toolUse('old', 'ls') + '\n' + reply('x'.repeat(8 * 1024 * 1024)) + '\n');
    const result = statSync(huge).size;
    appendFileSync(huge, toolResult('old', 'ok') + '\n');
    const page = await readPage(huge, fmt, { before: statSync(huge).size });
    expect(page.limited).toBe(true);
    expect(page.before).toBe(result);
    expect(page.end).toBe(statSync(huge).size);
    expect(page.items).toEqual([expect.objectContaining({ id: 'old', status: 'ok', output: 'ok', resultOnly: true })]);
    const gap = await readPage(huge, fmt, { before: page.before! });
    expect(gap.items).toEqual([]);
    expect(gap.limited).toBe(true);
    expect(gap.before).toBeLessThan(gap.end);
    const earlier = await readPage(huge, fmt, { before: gap.before! });
    expect(earlier.items).toEqual([expect.objectContaining({ id: 'old', status: 'unavailable' })]);
  });

  it('shows a bounded excerpt of an oversized message without losing earlier history', async () => {
    const f = file([prompt('更早的提问'), reply('开头\n' + '字'.repeat(260_000))].join('\n') + '\n');
    const page = await readPage(f, fmt, {});
    expect(page.limited).toBe(true);
    expect(page.items).toEqual([
      expect.objectContaining({ text: '更早的提问' }),
      expect.objectContaining({ markdown: expect.stringContaining('这条消息已截断') }),
    ]);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(512 * 1024);
    expect(page.before).toBeNull();
  });

  it('pages when a group of tool interactions would exceed the response budget', async () => {
    const lines = [prompt('问题'), toolUse('spanning', 'ls'), ...Array.from({ length: 55 }, (_, i) => reply(`${i} ${'字'.repeat(3900)}`)), toolResult('spanning', '完成')];
    const path = file(lines.join('\n') + '\n');
    const newest = await readPage(path, fmt, {});
    expect(newest.limited).toBe(true);
    expect(newest.items.some((item) => item.kind === 'assistant')).toBe(true);
    expect(newest.before).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(newest))).toBeLessThan(512 * 1024);
    const earlier = await readPage(path, fmt, { before: newest.before! });
    expect(earlier.items.length).toBeGreaterThan(0);
    expect(earlier.before === null || earlier.before < newest.before!).toBe(true);
  });

  it('last assistant line', async () => {
    const f = file(turns(2) + prompt('总结') + '\n' + reply('## 结论\n\n**测试** 全部通过，见 [报告](https://example.com/r)') + '\n');
    expect(await lastAssistantLine(f, fmt)).toBe('结论');
    const g = file(turns(1) + reply('- **214** 个测试全部通过，见 [报告](https://example.com/r)') + '\n');
    expect(await lastAssistantLine(g, fmt)).toBe('214 个测试全部通过，见 报告');
  });

  it('fills a page by what is shown, not by hidden records', async () => {
    const records: string[] = [];
    for (let i = 1; i <= 40; i++) records.push(prompt(`问题 ${i}`), reply(`回答 ${i}`), hidden(50 * 1024));
    const f = lines(...records);
    const page = await readPage(f, fmt, {});
    expect(page.items).toHaveLength(30);
    const older = await readPage(f, fmt, { before: page.before! });
    expect(older.items).toHaveLength(30);
  });

  it('never settles on a page with nothing to show', async () => {
    const ids = Array.from({ length: 35 }, (_, i) => `b${i}`);
    const batchCall = JSON.stringify({
      type: 'assistant', uuid: 'a-batch', timestamp: '2026-12-05T06:00:00.000Z', isSidechain: false,
      message: { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } })) },
    });
    const batchResult = JSON.stringify({
      type: 'user', uuid: 'u-batch', timestamp: '2026-12-05T06:00:01.000Z', isSidechain: false,
      message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) },
    });
    const f = lines(...turns(2).trim().split('\n'), batchCall, batchResult, hidden(100), hidden(100));
    const page = await readPage(f, fmt, {});
    expect(page.items.length).toBeGreaterThanOrEqual(35);
  });

  it('first page starts at the turn prompt past hidden records', async () => {
    const records = [...turns(3).trim().split('\n'), prompt('新任务')];
    for (let i = 0; i < 20; i++) records.push(toolUse(`n${i}`, 'ls'), toolResult(`n${i}`, 'a'));
    records.push(hidden(600 * 1024));
    for (let i = 0; i < 15; i++) records.push(toolUse(`m${i}`, 'pwd'), toolResult(`m${i}`, 'b'));
    records.push(hidden(600 * 1024), reply('完成'));
    const page = await readPage(lines(...records), fmt, {});
    expect(page.items[0]).toMatchObject({ kind: 'user', text: '新任务' });
    expect(page.items.at(-1)).toMatchObject({ kind: 'assistant', markdown: '完成' });
  });

  it('first page shows a long turn whole when it fits', async () => {
    const records = [prompt('上一轮'), reply('好'), prompt('重构')];
    for (let i = 0; i < 60; i++) records.push(toolUse(`r${i}`, 'ls'), toolResult(`r${i}`, 'ok'));
    const page = await readPage(lines(...records, reply('重构完成')), fmt, {});
    expect(page.items).toHaveLength(62);
    expect(page.items[0]).toMatchObject({ kind: 'user', text: '重构' });
  });

  it('first page falls back to the newest part when the turn has too many items', async () => {
    const records = [prompt('大任务')];
    for (let i = 0; i < 110; i++) records.push(toolUse(`m${i}`, 'ls'), toolResult(`m${i}`, 'ok'));
    const page = await readPage(lines(...records), fmt, {});
    expect(page.items).toHaveLength(30);
    expect(page.items.some((i) => i.kind === 'user')).toBe(false);
    expect(page.before).not.toBeNull();
  });

  it('first page looks back up to 8 MiB for the prompt', async () => {
    const near = [prompt('近的提问')];
    for (let i = 0; i < 6; i++) near.push(toolUse(`h${i}`, 'ls'), hidden(1024 * 1024), toolResult(`h${i}`, 'ok'));
    expect((await readPage(lines(...near, reply('好了')), fmt, {})).items[0]).toMatchObject({ text: '近的提问' });

    const far = [prompt('远的提问'), ...Array.from({ length: 9 }, () => hidden(1024 * 1024)), reply('最新回复')];
    const page = await readPage(lines(...far), fmt, {});
    expect(page.items.some((i) => i.kind === 'user')).toBe(false);
    expect(page.items.at(-1)).toMatchObject({ markdown: '最新回复' });
    expect(page.before).not.toBeNull();
  });

  it('first page anchors at the prompt the user interrupted, not the interrupt marker', async () => {
    const records = [...turns(2).trim().split('\n'), prompt('长任务')];
    for (let i = 0; i < 40; i++) records.push(toolUse(`i${i}`, 'ls'), toolResult(`i${i}`, 'ok'));
    records.push(prompt('[Request interrupted by user for tool use]'));
    const page = await readPage(lines(...records), fmt, {});
    expect(page.items[0]).toMatchObject({ kind: 'user', text: '长任务' });
  });

  it('Codex first page skips abort markers and answers to the agent’s questions', async () => {
    const message = (text: string) => JSON.stringify({
      type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    const call = (id: string) => JSON.stringify({
      type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: id, arguments: '{"cmd":"ls"}' },
    });
    const output = (id: string) => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: id, output: 'ok' } });
    const records = [message('上一轮'), message('长任务')];
    for (let i = 0; i < 20; i++) records.push(call(`a${i}`), output(`a${i}`));
    records.push(message('<send_user_message_question_reply>选第二个</send_user_message_question_reply>'));
    for (let i = 0; i < 20; i++) records.push(call(`b${i}`), output(`b${i}`));
    records.push(message('<turn_aborted>\n合成的中断说明\n</turn_aborted>'));
    const page = await readPage(lines(...records), FORMATS.codex, {});
    expect(page.items[0]).toMatchObject({ kind: 'user', text: '长任务' });
  });

  it('lastActionLine prefers the newest step', async () => {
    const f = lines(prompt('跑测试'), reply('先看一下'), toolUse('t1', 'npm test'));
    expect(await lastActionLine(f, fmt)).toBe('Bash · npm test');
  });

  it('lastActionLine shows a reply that came after the last tool', async () => {
    const f = lines(prompt('跑测试'), toolUse('t1', 'npm test'), toolResult('t1', 'ok'), reply('**测试**通过'));
    expect(await lastActionLine(f, fmt)).toBe('测试通过');
  });

  it('lastActionLine is null without replies or tools', async () => {
    expect(await lastActionLine(lines(prompt('跑测试')), fmt)).toBeNull();
  });

  it('lastActionLine does not reach back into the previous turn', async () => {
    expect(await lastActionLine(lines(prompt('上一轮'), reply('上一轮的结论'), prompt('新任务')), fmt)).toBeNull();
  });

  it('delivers complete records written before a >2 MiB unfinished trailing line', async () => {
    const f = file(turns(1));
    const { end } = await readPage(f, fmt, {});
    const complete = reply('完整消息') + '\n';
    const completeEnd = end + Buffer.byteLength(complete);
    appendFileSync(f, complete + reply('z'.repeat(2_300_000)));
    const delta = await readSince(f, fmt, end);
    expect(delta).toEqual({
      reset: false,
      end: completeEnd,
      items: [expect.objectContaining({ markdown: '完整消息' })],
    });
    expect(await readSince(f, fmt, completeEnd)).toEqual({ reset: false, items: [], end: completeEnd });
  });

  it('clips oversized compact summaries and never returns an empty page before trailing hidden records', async () => {
    const compact = JSON.stringify({
      type: 'user', uuid: 'c-big', timestamp: '2026-12-05T06:00:00.000Z', isSidechain: false, isCompactSummary: true,
      message: { role: 'user', content: '摘'.repeat(260_000) },
    });
    const page = await readPage(lines(prompt('开始'), compact), fmt, {});
    expect(page.limited).toBe(true);
    expect(page.items.at(-1)).toMatchObject({ kind: 'compact', excerpt: true });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(512 * 1024);

    // Huge single record with many blocks followed by trailing hidden records.
    const bigBlocks = JSON.stringify({
      type: 'assistant', uuid: 'a-huge', timestamp: '2026-12-05T06:00:00.000Z', isSidechain: false,
      message: { role: 'assistant', content: Array.from({ length: 40 }, (_, i) => ({ type: 'text', text: `${i} ` + '字'.repeat(5000) })) },
    });
    const trailing = await readPage(lines(bigBlocks, hidden(200), hidden(200)), fmt, {});
    expect(trailing.items.length).toBeGreaterThan(0);
    expect(trailing.limited).toBe(true);
  });
});
