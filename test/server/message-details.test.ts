import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORMATS, readPage, readPageFrom } from '../../src/server/transcripts/paging.js';
import { readOpenedSince } from '../../src/server/transcripts/delta.js';
import { openTranscript } from '../../src/server/transcripts/file.js';
import { compactMessages, readMessageText } from '../../src/server/transcripts/message-details.js';
import { parseLines } from '../../src/server/transcripts/scan.js';
import type { ChatItem } from '../../src/shared/types.js';
import { prompt, reply } from '../helpers/claudeGen.js';

function fixture(lines: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'hw-message-'));
  const path = join(root, 'sample.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return { path, root };
}

// 合成的长消息（像贴进来的日志），约 8800 字
const long = Array.from({ length: 800 }, (_, i) => `合成日志第 ${i} 行`).join('\n');
const codex = (payload: object) => JSON.stringify({ type: 'response_item', payload });
const scopeOf = (format: 'claude' | 'codex' | 'agy') => ({ format, paneId: 'w1:p1', cwd: '/repo' });

describe('long messages on demand', () => {
  it.each([
    ['claude', [prompt(long), reply('好')]],
    ['codex', [
      codex({ type: 'message', role: 'user', content: [{ type: 'input_text', text: long }] }),
      codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好' }] }),
    ]],
    ['agy', [JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: long })]],
  ] as const)('sends the start of a long %s message and reads the rest on demand', async (format, lines) => {
    const source = fixture([...lines]);
    const scope = scopeOf(format);
    const page = await readPage(source, FORMATS[format], { tools: scope });
    const msg = page.items.find((i) => i.kind === 'user');
    if (msg?.kind !== 'user') throw new Error('no user item');
    expect(msg.text.length).toBeLessThan(2000);
    expect(long.startsWith(msg.text)).toBe(true);
    expect(msg.textToken).toBeTruthy();
    expect(await readMessageText(source, scope, msg.textToken!)).toBe(long);
    // 标识绑定窗格和目录，改一个字符也不行
    expect(await readMessageText(source, { ...scope, cwd: '/other' }, msg.textToken!)).toBeNull();
    expect(await readMessageText(source, { ...scope, paneId: 'w1:p2' }, msg.textToken!)).toBeNull();
    expect(await readMessageText(source, scope, '0' + msg.textToken!)).toBeNull();
    expect(await readMessageText(source, scope, 'not-a-token')).toBeNull();
  });

  it('keeps short messages whole and sends everything to clients that do not ask for compact pages', async () => {
    const shortish = '合'.repeat(3000);
    const source = fixture([prompt(shortish), reply('好'), prompt(long)]);
    const compact = await readPage(source, FORMATS.claude, { tools: scopeOf('claude') });
    expect(compact.items[0]).toMatchObject({ kind: 'user', text: shortish });
    expect(compact.items[0]).not.toHaveProperty('textToken');
    const full = await readPage(source, FORMATS.claude, {});
    expect(full.items[2]).toMatchObject({ kind: 'user', text: long });
    expect(full.items[2]).not.toHaveProperty('textToken');
  });

  it.each([
    ['ascii', 'log line 0123456789\n'.repeat(30_000)],
    ['chinese', '合成日志内容'.repeat(33_400)],
  ])('makes a message too large for one page readable in full (%s)', async (_label, huge) => {
    const source = fixture([prompt(huge), reply('好')]);
    const scope = scopeOf('claude');
    // 不要求精简页面时，这么大的消息只能截断
    expect((await readPage(source, FORMATS.claude, {})).items[0]).toMatchObject({ kind: 'user', excerpt: true });
    const msg = (await readPage(source, FORMATS.claude, { tools: scope })).items[0]!;
    if (msg.kind !== 'user') throw new Error('no user item');
    expect(msg).not.toHaveProperty('excerpt');
    expect(msg.text.length).toBeLessThan(2000);
    expect(await readMessageText(source, scope, msg.textToken!) === huge).toBe(true);
  });

  it('leaves long replies from the agent whole', async () => {
    const source = fixture([prompt('合成提问'), reply(long)]);
    const page = await readPage(source, FORMATS.claude, { tools: scopeOf('claude') });
    expect(page.items[1]).toMatchObject({ kind: 'assistant', markdown: long });
  });

  it('defers a compact summary the same way', async () => {
    const summary = JSON.stringify({
      type: 'user', uuid: 'u-compact', timestamp: '2026-12-05T08:00:00.000Z', isSidechain: false,
      isCompactSummary: true, message: { role: 'user', content: long },
    });
    const source = fixture([prompt('合成提问'), summary, reply('继续')]);
    const scope = scopeOf('claude');
    const page = await readPage(source, FORMATS.claude, { tools: scope });
    const note = page.items.find((i) => i.kind === 'compact');
    if (note?.kind !== 'compact') throw new Error('no compact item');
    expect(note.text.length).toBeLessThan(2000);
    expect(await readMessageText(source, scope, note.textToken!)).toBe(long);
  });

  it('defers a long message that arrives as a live update', async () => {
    const source = fixture([prompt('合成提问'), reply('好')]);
    const after = statSync(source.path).size;
    appendFileSync(source.path, prompt(long) + '\n');
    const scope = scopeOf('claude');
    const opened = await openTranscript(source);
    try {
      const delta = await readOpenedSince(opened, FORMATS.claude, after, undefined, undefined, scope);
      if (delta.reset) throw new Error('unexpected reset');
      const msg = delta.items.find((i) => i.kind === 'user');
      if (msg?.kind !== 'user') throw new Error('no user item');
      expect(msg.textToken).toBeTruthy();
      expect(await readMessageText(source, scope, msg.textToken!)).toBe(long);
    } finally {
      await opened.file.close();
    }
  });

  it('defers a long message on a page opened from the prompt index', async () => {
    const source = fixture([prompt('合成提问'), reply('好'), prompt(long), reply('看过了')]);
    const scope = scopeOf('claude');
    const { transcriptId } = await readPage(source, FORMATS.claude, {});
    const page = await readPageFrom(source, FORMATS.claude, { from: 0, transcriptId, tools: scope });
    const msg = page.items.find((i) => i.kind === 'user' && i.textToken);
    if (msg?.kind !== 'user') throw new Error('no deferred user item');
    expect(long.startsWith(msg.text) && msg.text.length < 2000).toBe(true);
    expect(await readMessageText(source, scope, msg.textToken!)).toBe(long);
  });

  it('rejects a token once the file is replaced or the line is rewritten in place', async () => {
    const lines = [prompt(long), reply('好')];
    const source = fixture(lines);
    const scope = scopeOf('claude');
    const page = await readPage(source, FORMATS.claude, { tools: scope });
    const token = (page.items[0] as { textToken?: string }).textToken!;
    // 同样长度、不同内容：位置对得上，内容对不上
    writeFileSync(source.path, lines.join('\n').replace('合成日志第 7 行', '改过日志第 7 行') + '\n');
    expect(await readMessageText(source, scope, token)).toBeNull();
    renameSync(source.path, source.path + '.old');
    writeFileSync(source.path, lines.join('\n') + '\n');
    expect(await readMessageText(source, scope, token)).toBeNull();
  });

  it('sends the whole message when one line of the record does not give the same text', () => {
    // 页面里这条消息的文字和单独解析那一行得到的不一样：不能把那一行当成它的全文
    const line = prompt(long);
    const [record] = parseLines(Buffer.from(line + '\n'), 0);
    const shown: ChatItem = { kind: 'user', id: (record!.value as { uuid: string }).uuid, ts: null, text: `${long}\n后面还接着别的内容` };
    const out = compactMessages([shown], [record!], FORMATS.claude, scopeOf('claude'), 'a'.repeat(64));
    expect(out).toEqual([shown]);
  });
});
