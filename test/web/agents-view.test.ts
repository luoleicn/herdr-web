import { describe, it, expect } from 'vitest';
import { applyFilter, counts, relativeTimeZh, statusLabel } from '../../src/web/agents-view.js';
import { snapshot } from './fixtures.js';

describe('agents view logic', () => {
  it('filters', () => {
    const g = snapshot().groups;
    expect(counts(g)).toEqual({ all: 5, blocked: 1, working: 2, done: 1 });
    const working = applyFilter(g, 'working');
    expect(working[0]!.agents.map((a) => a.paneId)).toEqual(['w1:p2', 'w1:p3']);
    expect(working).toHaveLength(2);
    expect(applyFilter(g, 'all')).toEqual(g);
  });

  it('relative time', () => {
    const now = 1_800_000_000_000;
    expect(relativeTimeZh(now - 30_000, now)).toBe('刚刚');
    expect(relativeTimeZh(now - 4 * 60_000, now)).toBe('4 分钟前');
    expect(relativeTimeZh(now - 2 * 3600_000, now)).toBe('2 小时前');
    expect(relativeTimeZh(now - 3 * 86400_000, now)).toBe('3 天前');
    expect(relativeTimeZh(null, now)).toBe('');
  });

  it('status labels', () => {
    expect(['idle', 'working', 'blocked', 'done', 'unknown'].map((s) => statusLabel(s as never))).toEqual([
      '空闲', '进行中', '等你确认', '完成', '未知',
    ]);
  });
});
