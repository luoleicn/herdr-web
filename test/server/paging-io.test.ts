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
const { turns } = await import('../helpers/claudeGen.js');

describe('transcript paging io', () => {
  it('does not read whole file for first page', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'hw-big-')), 'big.jsonl');
    writeFileSync(f, turns(60_000, ' '.repeat(200)));
    counter.bytes = 0;
    const page = await readPage(f, FORMATS.claude, {});
    expect(page.items.length).toBeGreaterThanOrEqual(30);
    expect(counter.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
