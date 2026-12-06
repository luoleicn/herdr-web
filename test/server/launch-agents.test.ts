import { describe, it, expect, vi } from 'vitest';
import { AgentDetector, LAUNCHABLE, parseDetected } from '../../src/server/launch/agents.js';

describe('installed agent detection', () => {
  it('knows how to resume each launchable agent', () => {
    expect(LAUNCHABLE.claude.resumeArgs?.('id-1')).toEqual(['--resume', 'id-1']);
    expect(LAUNCHABLE.codex.resumeArgs?.('id-1')).toEqual(['resume', 'id-1']);
    expect(LAUNCHABLE.agy.resumeArgs).toBeNull();
    // Codex 在终端标题里显示线程 ID，网关据此确认窗格里的对话
    expect(LAUNCHABLE.codex.startArgs).toEqual(['-c', 'tui.terminal_title=["thread-name","project-name","thread-id"]']);
    expect(LAUNCHABLE.claude.startArgs).toEqual([]);
    expect(LAUNCHABLE.agy.startArgs).toEqual([]);
    expect(Object.values(LAUNCHABLE).map((a) => [a.executable, a.label])).toEqual([
      ['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity'],
    ]);
  });

  it('parses only "<kind> found" lines', () => {
    expect(parseDetected('banner\nclaude found\nagy found\ngemini found\n  codex found\nclaude found\n')).toEqual(['claude', 'agy']);
  });

  it('uses the configured list without starting a shell', async () => {
    const run = vi.fn();
    expect(await new AgentDetector({ override: ['codex'], run }).available()).toEqual(['codex']);
    expect(run).not.toHaveBeenCalled();
  });

  it('probes once per ten minutes and shares a probe between callers', async () => {
    let t = 0;
    const run = vi.fn(async () => 'codex found\nclaude found\n');
    const d = new AgentDetector({ override: null, run, now: () => t, shell: '/bin/zsh', env: { HOME: '/home/u', USER: 'u' } });
    expect(await Promise.all([d.available(), d.available()])).toEqual([['claude', 'codex'], ['claude', 'codex']]);
    t = 599_000;
    await d.available();
    expect(run).toHaveBeenCalledTimes(1);
    t = 600_001;
    await d.available();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0]).toBe('/bin/zsh');
    expect(run.mock.calls[0]![1]).toContain('command -v');
    expect(run.mock.calls[0]![2]).toEqual({ HOME: '/home/u', USER: 'u', SHELL: '/bin/zsh', TERM: 'dumb' });
    expect(run.mock.calls[0]![3]).toBe(10_000);
  });

  it('returns nothing after a failed probe and retries a minute later', async () => {
    let t = 0;
    const run = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue('agy found\n');
    const d = new AgentDetector({ override: null, run, now: () => t });
    expect(await d.available()).toEqual([]);
    t = 59_000;
    expect(await d.available()).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
    t = 60_001;
    expect(await d.available()).toEqual(['agy']);
  });

  it('warms the cache in the background', async () => {
    const run = vi.fn(async () => 'claude found\n');
    const d = new AgentDetector({ override: null, run });
    d.warm();
    expect(await d.available()).toEqual(['claude']);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
