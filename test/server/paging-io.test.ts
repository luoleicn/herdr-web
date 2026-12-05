import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
const { reply, turns } = await import('../helpers/claudeGen.js');

describe('transcript paging io', () => {
  it('does not read whole file for first page', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-big-')), 'big.jsonl');
    writeFileSync(f, turns(60_000, ' '.repeat(200)));
    counter.bytes = 0;
    const page = await readPage(f, FORMATS.claude, {});
    expect(page.items.length).toBeGreaterThanOrEqual(30);
    expect(counter.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('can page past a huge record without raising the per-request read limit', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-overlong-')), 'record.jsonl');
    writeFileSync(f, turns(1) + reply('x'.repeat(5 * 1024 * 1024)) + '\n');
    let before: number | undefined;
    for (let i = 0; i < 4; i++) {
      counter.bytes = 0;
      const page = await readPage(f, FORMATS.claude, { before });
      expect(counter.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
      if (page.before === null) {
        expect(page.items[0]).toMatchObject({ kind: 'user', text: '问题 1' });
        return;
      }
      expect(page.before).toBeLessThan(before ?? page.end);
      before = page.before;
    }
    throw new Error('Did not reach readable history');
  });
});
