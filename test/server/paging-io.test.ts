import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const counter = vi.hoisted(() => ({ bytes: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const m = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...m,
    open: async (...args: Parameters<typeof m.open>) => {
      const fh = await m.open(...args);
      const read = fh.read.bind(fh) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (fh as unknown as { read: unknown }).read = async (...r: unknown[]) => {
        const res = await read(...r);
        counter.bytes += res.bytesRead;
        return res;
      };
      return fh;
    },
  };
});

const { FORMATS, readPage } = await import('../../src/server/transcripts/paging.js');
const { hidden, reply, turns } = await import('../helpers/claudeGen.js');

describe('transcript paging io', () => {
  it('does not read whole file for first page', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-big-')), 'big.jsonl');
    writeFileSync(f, turns(60_000, ' '.repeat(200)));
    counter.bytes = 0;
    const page = await readPage(f, FORMATS.claude, {});
    expect(page.items.length).toBeGreaterThanOrEqual(30);
    expect(counter.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('can page past a huge record within the per-request read limit', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-overlong-')), 'record.jsonl');
    writeFileSync(f, turns(1) + reply('x'.repeat(5 * 1024 * 1024)) + '\n');
    // 打开对话时为找到这一轮的提问最多读 8 MiB；更早的页内容太少时也一样。
    counter.bytes = 0;
    expect((await readPage(f, FORMATS.claude, {})).items[0]).toMatchObject({ kind: 'user', text: '问题 1' });
    expect(counter.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    let before: number | undefined = statSync(f).size;
    for (let i = 0; i < 4; i++) {
      counter.bytes = 0;
      const page = await readPage(f, FORMATS.claude, { before });
      expect(counter.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      if (page.before === null) {
        expect(page.items[0]).toMatchObject({ kind: 'user', text: '问题 1' });
        return;
      }
      expect(page.before).toBeLessThan(before ?? page.end);
      before = page.before;
    }
    throw new Error('Did not reach readable history');
  });

  it('keeps reading an older page past 2 MiB only while it has too little to show', async () => {
    const older = async (gap: number) => {
      const f = join(mkdtempSync(join(tmpdir(), 'hw-sparse-')), 'sparse.jsonl');
      const lines = Array.from({ length: 200 }, (_, i) => `${hidden(gap)}\n${reply(`第 ${i} 条`)}`);
      writeFileSync(f, turns(1) + lines.join('\n') + '\n');
      counter.bytes = 0;
      const page = await readPage(f, FORMATS.claude, { before: statSync(f).size });
      return { n: page.items.length, read: counter.bytes };
    };
    const sparse = await older(200 * 1024);
    expect(sparse.n).toBeGreaterThanOrEqual(15);
    expect(sparse.read).toBeLessThanOrEqual(8 * 1024 * 1024);
    // 2 MiB 里已经有二十来条，不必再读
    const enough = await older(90 * 1024);
    expect(enough.n).toBeGreaterThanOrEqual(15);
    expect(enough.read).toBeLessThanOrEqual(2.25 * 1024 * 1024);
    // 记录大到 8 MiB 里也凑不够：停在上限，仍能往前推进
    const rare = await older(1024 * 1024);
    expect(rare.n).toBeGreaterThan(0);
    expect(rare.read).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('first page reads at most 8 MiB while looking for the prompt', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-far-')), 'far.jsonl');
    writeFileSync(f, turns(1) + Array.from({ length: 12 }, () => hidden(1024 * 1024)).join('\n') + '\n' + reply('最新') + '\n');
    counter.bytes = 0;
    const page = await readPage(f, FORMATS.claude, {});
    expect(counter.bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(page.items.at(-1)).toMatchObject({ markdown: '最新' });
  });
});
