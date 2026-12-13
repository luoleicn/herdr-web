import { describe, it, expect, afterEach } from 'vitest';
import { applyFilter, counts, relativeTime, statusLabel, turnDuration, turnLine } from '../../src/web/agents-view.js';
import { language } from '../../src/web/locale.js';
import { snapshot, summary } from './fixtures.js';

describe('this turn of a running agent', () => {
  const now = 1_800_000_000_000;
  const running = (steps: number | null) =>
    summary({ paneId: 'w1:p1', status: 'working', preview: 'Bash · npm test', turn: { steps, startedAt: now } });
  afterEach(() => { language.value = 'zh'; });

  it('says how long the turn has run', () => {
    expect(turnDuration(null, now)).toBe('');
    expect(turnDuration(now - 30_000, now)).toBe('不到 1 分钟');
    expect(turnDuration(now - 12 * 60_000, now)).toBe('12 分钟');
    expect(turnDuration(now - 65 * 60_000, now)).toBe('1 小时 5 分');
  });

  it('puts the step before the latest action', () => {
    expect(turnLine(running(23))).toBe('第 23 步 · Bash · npm test');
    expect(turnLine(running(null))).toBe('Bash · npm test');
    expect(turnLine({ ...running(4), preview: '' })).toBe('第 4 步');
  });

  it('says nothing about steps before the first one', () => {
    expect(turnLine({ ...running(0), preview: '' })).toBe('');
    expect(turnLine({ ...running(0), preview: '我先看一下' })).toBe('我先看一下');
  });

  it('speaks English too', () => {
    language.value = 'en';
    expect(turnLine(running(23))).toBe('Step 23 · Bash · npm test');
    expect(turnDuration(now - 12 * 60_000, now)).toBe('12 min');
    expect(turnDuration(now - 30_000, now)).toBe('<1 min');
    expect(turnDuration(now - 65 * 60_000, now)).toBe('1 h 5 min');
  });
});

describe('agents view logic', () => {
  it('filters', () => {
    const g = snapshot().groups;
    expect(counts(g)).toEqual({ all: 5, blocked: 1, working: 2, recentlyDone: 1 });
    const working = applyFilter(g, 'working');
    expect(working[0]!.agents.map((a) => a.paneId)).toEqual(['w1:p2', 'w1:p3']);
    expect(working).toHaveLength(2);
    expect(applyFilter(g, 'recentlyDone')[0]!.agents.map((a) => a.paneId)).toEqual(['w1:p4']);
    expect(applyFilter(g, 'all')).toEqual(g);
  });

  it('relative time', () => {
    const now = 1_800_000_000_000;
    expect(relativeTime(now - 30_000, now)).toBe('刚刚');
    expect(relativeTime(now - 4 * 60_000, now)).toBe('4 分钟前');
    expect(relativeTime(now - 2 * 3600_000, now)).toBe('2 小时前');
    expect(relativeTime(now - 3 * 86400_000, now)).toBe('3 天前');
    expect(relativeTime(null, now)).toBe('');
  });

  it('status labels', () => {
    expect(['idle', 'working', 'blocked', 'done', 'unknown'].map((s) => statusLabel(s as never))).toEqual([
      '空闲', '进行中', '等你确认', '完成', '未知',
    ]);
  });
});
