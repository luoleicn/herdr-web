import { describe, expect, it } from 'vitest';
import { createErrorLog } from '../../src/server/errlog.js';

function harness() {
  const lines: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  const log = createErrorLog({ write: (line) => lines.push(line), now: () => clock.now });
  return { lines, clock, log };
}

const failure = (code?: string) => Object.assign(new Error('/home/someone/private/file.jsonl: secret text'), code ? { code } : {});

describe('error log', () => {
  it('records where it failed and the error kind, never the message', () => {
    const { lines, log } = harness();
    log.report('api POST /api/agents/:paneId/keys', failure('ENOSPC'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^herdr-web: api POST \/api\/agents\/:paneId\/keys failed: Error ENOSPC( at \S+:\d+)?$/);
    expect(lines[0]).not.toContain('secret');
    expect(lines[0]).not.toContain('/home/');
  });

  it('writes the same failure at most once a minute and counts the rest', () => {
    const { lines, clock, log } = harness();
    for (let i = 0; i < 5; i++) log.report('live agents', new TypeError('x'));
    expect(lines).toHaveLength(1);
    clock.now += 60_000;
    log.report('live agents', new TypeError('x'));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('4 more in the last minute');
  });

  it('ignores codes that are not plain identifiers and things that are not errors', () => {
    const { lines, log } = harness();
    log.report('a', Object.assign(new Error('m'), { code: 'has spaces /etc/passwd' }));
    log.report('b', 'just a string');
    expect(lines[0]).toMatch(/^herdr-web: a failed: Error( at \S+:\d+)?$/);
    expect(lines[1]).toBe('herdr-web: b failed: string');
  });

  it('keeps a bounded number of failure kinds in memory', () => {
    const { lines, log } = harness();
    for (let i = 0; i < 200; i++) log.report(`place ${i}`, new Error('x'));
    log.report('place 0', new Error('x'));
    expect(lines).toHaveLength(201);
  });
});
