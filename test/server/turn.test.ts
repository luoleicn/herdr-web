import { describe, it, expect } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FORMATS } from '../../src/server/transcripts/paging.js';
import { readTurn } from '../../src/server/transcripts/turn.js';
import { prompt, reply, toolResult, toolUse } from '../helpers/claudeGen.js';

const fmt = FORMATS.claude;

function file(...records: string[]): string {
  const f = join(mkdtempSync(join(tmpdir(), 'hw-turn-')), 't.jsonl');
  writeFileSync(f, records.map((r) => `${r}\n`).join(''));
  return f;
}

const timeOf = (record: string) => Date.parse((JSON.parse(record) as { timestamp: string }).timestamp);

/** 一条记录里并行发起两个工具调用。 */
function parallel(a: string, b: string): string {
  return JSON.stringify({
    type: 'assistant', uuid: `a-${a}`, timestamp: '2026-12-05T07:00:00.000Z', isSidechain: false,
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: a, name: 'Read', input: { file_path: '/repo/my-project/a.ts' } },
        { type: 'tool_use', id: b, name: 'Read', input: { file_path: '/repo/my-project/b.ts' } },
      ],
    },
  });
}

describe('turn tracker', () => {
  it('counts tool calls since the last prompt and takes its time', async () => {
    const p = prompt('跑测试');
    const f = file(prompt('旧任务'), toolUse('o1', 'ls'), p, toolUse('t1', 'npm test'), toolResult('t1', 'ok'), parallel('t2', 't3'), reply('好'));
    expect(await readTurn(f, fmt)).toMatchObject({ steps: 3, startedAt: timeOf(p), end: statSync(f).size });
  });

  it('reads only what was appended', async () => {
    const f = file(prompt('跑测试'), toolUse('t1', 'npm test'));
    const first = await readTurn(f, fmt);
    appendFileSync(f, toolUse('t2', 'npm run build') + '\n');
    const next = await readTurn(f, fmt, { ...first, steps: 100 });
    expect(next.steps).toBe(101);
    expect(next.end).toBe(statSync(f).size);
  });

  it('starts over at a new prompt', async () => {
    const f = file(prompt('跑测试'), toolUse('t1', 'npm test'), toolUse('t2', 'npm run build'));
    const first = await readTurn(f, fmt);
    const p = prompt('再部署');
    appendFileSync(f, `${p}\n${toolUse('t3', 'deploy')}\n`);
    expect(await readTurn(f, fmt, first)).toMatchObject({ steps: 1, startedAt: timeOf(p) });
  });

  it('waits for a partial last line', async () => {
    const f = file(prompt('跑测试'), toolUse('t1', 'npm test'));
    const first = await readTurn(f, fmt);
    appendFileSync(f, toolUse('t2', 'npm run build'));
    const partial = await readTurn(f, fmt, first);
    expect(partial).toMatchObject({ steps: 1, end: first.end });
    appendFileSync(f, '\n');
    expect(await readTurn(f, fmt, partial)).toMatchObject({ steps: 2, end: statSync(f).size });
  });

  it('recounts when the transcript identity changes', async () => {
    const a = file(prompt('甲'), toolUse('t1', 'ls'));
    const prev = { ...(await readTurn(a, fmt)), steps: 100 };
    const b = file(prompt('乙'), toolUse('t2', 'ls'), toolUse('t3', 'pwd'), reply('x'.repeat(500)));
    expect((await readTurn(b, fmt, prev)).steps).toBe(2);
  });

  it('recounts when the file got shorter', async () => {
    const f = file(prompt('跑测试'), reply('x'.repeat(5000)), toolUse('t1', 'npm test'));
    const prev = { ...(await readTurn(f, fmt)), steps: 100 };
    writeFileSync(f, `${prompt('新的')}\n${toolUse('t2', 'ls')}\n`);
    expect((await readTurn(f, fmt, prev)).steps).toBe(1);
  });

  it('rescans after a large append', async () => {
    const f = file(prompt('跑测试'), toolUse('t1', 'npm test'));
    const prev = { ...(await readTurn(f, fmt)), steps: 100 };
    appendFileSync(f, `${reply('x'.repeat(1.5 * 1024 * 1024))}\n${toolUse('t2', 'npm run build')}\n`);
    expect((await readTurn(f, fmt, prev)).steps).toBe(2);
  });

  it('is unknown until the next prompt when the prompt is too far back', async () => {
    const f = file(prompt('早'), reply('x'.repeat(3 * 1024 * 1024)), toolUse('t1', 'ls'));
    const first = await readTurn(f, fmt);
    expect(first).toMatchObject({ steps: null, startedAt: null, end: statSync(f).size });
    appendFileSync(f, `${toolUse('t2', 'pwd')}\n`);
    const still = await readTurn(f, fmt, first);
    expect(still.steps).toBeNull();
    const p = prompt('晚');
    appendFileSync(f, `${p}\n${toolUse('t3', 'ls')}\n`);
    expect(await readTurn(f, fmt, still)).toMatchObject({ steps: 1, startedAt: timeOf(p) });
  });

  it('does not restart at an automatic compact summary', async () => {
    const p = prompt('跑测试');
    const compact = JSON.stringify({
      type: 'user', uuid: 'u-compact', timestamp: '2026-12-05T08:00:00.000Z', isSidechain: false, isCompactSummary: true,
      message: { role: 'user', content: 'This session is being continued from a previous conversation. Summary: …' },
    });
    const f = file(p, toolUse('t1', 'npm test'), toolResult('t1', 'ok'), compact, toolUse('t2', 'npm run build'));
    expect(await readTurn(f, fmt)).toMatchObject({ steps: 2, startedAt: timeOf(p) });
  });

  it('does not restart at instructions Codex injects mid-task', async () => {
    const at = (s: number) => `2026-12-05T06:00:0${s}.000Z`;
    const message = (s: number, text: string) => JSON.stringify({
      timestamp: at(s), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    const call = (s: number, id: string) => JSON.stringify({
      timestamp: at(s), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: id, arguments: '{"cmd":"ls"}' },
    });
    const f = file(message(1, '整理文档'), call(2, 'c1'), message(3, '# AGENTS.md instructions\n\n<INSTRUCTIONS>…</INSTRUCTIONS>'), call(4, 'c2'));
    expect(await readTurn(f, FORMATS.codex)).toMatchObject({ steps: 2, startedAt: Date.parse(at(1)) });
  });

  it('counts Codex calls', async () => {
    const fixture = resolve(import.meta.dirname, '../fixtures/codex/rollout-basic.jsonl');
    const f = file(...readFileSync(fixture, 'utf8').trim().split('\n'));
    const turn = await readTurn(f, FORMATS.codex);
    expect(turn.steps).toBe(2);
    expect(typeof turn.startedAt).toBe('number');
  });
});
