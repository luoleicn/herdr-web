import { describe, expect, it } from 'vitest';
import { parseActivity } from '../../src/server/activity.js';

describe('working status line', () => {
  it.each([
    ['✽ Cogitating… (1m 12s · ↓ 1.2k tokens)', 72, '1.2k'],
    ['✻ Thinking… (45s · ↑ 380 tokens · esc to interrupt)', 45, '380'],
    ['• Working (12s • esc to interrupt)', 12, null],
    ['• Working (1h 02m 03s • esc to interrupt)', 3723, null],
    ['✶ Working… (1h 2m · esc to interrupt)', 3720, null],
    ['✶ Working… (↓ 14 tokens)', null, '14'],
    ['✽ Reading (cached)… (1m 5s · ↓ 1,250 tokens)', 65, '1,250'],
    ['✽ Thinking… (2m · ↓ 1.2m tokens)', 120, '1.2m'],
  ])('parses %s', (line, elapsedSec, tokens) => {
    expect(parseActivity(`● 上一段回复\n\n${line}\n────────\n❯ `)).toEqual({ elapsedSec, tokens });
  });

  it('uses the last recognized status even when its details are missing', () => {
    expect(parseActivity('• Working (7s • esc to interrupt)\n✶ Working… (esc to interrupt)')).toEqual({ elapsedSec: null, tokens: null });
    expect(parseActivity('● 一段回复… (见上文)\n普通文字')).toEqual({ elapsedSec: null, tokens: null });
  });
});
