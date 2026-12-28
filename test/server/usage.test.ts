import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { agyGroups, claudeGroups, codexGroups } from '../../src/server/usage/parse.js';
import { readClaudeUsage, runtimeDir, saveClaudeUsage } from '../../src/server/usage/claude.js';
import { UsageService } from '../../src/server/usage/service.js';
import { queryCli } from '../../src/server/usage/cli.js';
import { readTaskResult, usageTaskArgs } from '../../src/server/usage/user-task.js';

const agent = (kind: string) => ({ agent: kind } as RawAgent);
const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'quota-test-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('account limits', () => {
  it('runs only a fixed, time-limited user task with no pane data or custom arguments', () => {
    for (const kind of ['codex', 'agy'] as const) {
      const args = usageTaskArgs(kind);
      expect(args).toEqual(expect.arrayContaining([
        '--user', '--wait', '--collect', '--pipe', '--quiet', '--property=RuntimeMaxSec=16s',
        '--unit=herdr-web-usage-' + kind, '--property=UMask=0077',
      ]));
      expect(args.slice(args.indexOf('--') + 1)).toEqual([process.execPath, expect.stringMatching(/\/usage\/worker\.js$/), kind]);
    }
    expect(() => usageTaskArgs('another' as 'agy')).toThrow(/unsupported/);
  });

  it('verifies the originating provider and only returns approved fields from the task', () => {
    const group = { label: 'Model A', weekly: { remaining: 0, resetsAt: null, note: 'private' }, extra: 'private' };
    const data = JSON.stringify({ kind: 'agy', groups: [group], debug: 'private' });
    expect(readTaskResult(data, 'agy')).toEqual([{ label: 'Model A', weekly: { remaining: 0, resetsAt: null } }]);
    expect(() => readTaskResult(data, 'codex')).toThrow();
    expect(() => readTaskResult(JSON.stringify({ kind: 'agy', groups: Array(13).fill(group) }), 'agy')).toThrow();
    expect(() => readTaskResult('malformed', 'agy')).toThrow();
    expect(() => readTaskResult(JSON.stringify({ kind: 'agy', groups: [{ label: '', weekly: { remaining: 101, resetsAt: null } }] }), 'agy')).toThrow();
  });

  it('selects the Codex bucket by ID and respects each duration even if only weekly is present', () => {
    const weekly = { usedPercent: 23, windowDurationMins: 10080, resetsAt: 2_000_000_000 };
    expect(codexGroups({
      rateLimits: { primary: { usedPercent: 98, windowDurationMins: 300 } },
      rateLimitsByLimitId: { codex: { primary: weekly, secondary: null } },
    })).toEqual([{ label: '', weekly: { remaining: 77, resetsAt: 2_000_000_000_000 } }]);
    expect(codexGroups({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 }, secondary: weekly } }))
      .toMatchObject([{ fiveHour: { remaining: 0, resetsAt: null }, weekly: { remaining: 77 } }]);
    expect(codexGroups({ rateLimits: { primary: { ...weekly, windowDurationMins: 15 } } })).toEqual([]);
  });

  it('keeps AGY model groups distinct, converts fractions and omits unknown buckets', () => {
    const input = { command: { data: { groups: [
      { name: 'Model A', buckets: [{ window: 'weekly', remaining_fraction: 0.875, reset_time: '2031-01-01T04:00:00Z' },
        { window: '5h', remaining_fraction: 0, reset_time: '' }] },
      { name: 'Model B', buckets: [{ window: '5h', remaining_fraction: 1 }, { window: 'weekly', remaining_fraction: -1 }] },
      { name: 'Model C', buckets: [{ window: 'daily', remaining_fraction: 0.5 }] }, null,
    ] } }, response: 'private fixture' };
    expect(agyGroups(input)).toEqual([
      { label: 'Model A', fiveHour: { remaining: 0, resetsAt: null }, weekly: { remaining: 87.5, resetsAt: Date.parse('2031-01-01T04:00:00Z') } },
      { label: 'Model B', fiveHour: { remaining: 100, resetsAt: null } },
    ]);
  });

  it('does not guess missing, malformed or out of range limits', () => {
    for (const value of [null, 'x', [], 3, { five_hour: { used_percentage: '50' }, seven_day: { used_percentage: 101 } }]) {
      expect(claudeGroups(value)).toEqual([]);
      expect(agyGroups(value)).toEqual([]);
      expect(codexGroups(value)).toEqual([]);
    }
  });

  it('stores only Claude rate limit numbers under the session digest and handles both ways Herdr reports a session', async () => {
    const dir = temp();
    const session = { agent: 'claude', kind: 'id' as const, value: 'fixture-session' };
    const raw = { ...agent('claude'), agent_session: session };
    await saveClaudeUsage({
      session_id: session.value, workspace: 'sensitive fixture', rate_limits: {
        five_hour: { used_percentage: 8.5, resets_at: 2_000_000_000 }, seven_day: { used_percentage: 100, detail: 'sensitive fixture' },
      },
    }, dir);
    expect(await readClaudeUsage(raw, dir)).toMatchObject({ groups: [
      { fiveHour: { remaining: 91.5, resetsAt: 2_000_000_000_000 }, weekly: { remaining: 0, resetsAt: null } },
    ] });
    const path = { ...raw, agent_session: { ...session, kind: 'path' as const, value: '/repo/fixture-session.jsonl' } };
    expect(await readClaudeUsage(path, dir)).toEqual(await readClaudeUsage(raw, dir));
    const file = join(dir, readdirSync(dir)[0]!);
    expect(readFileSync(file, 'utf8')).not.toMatch(/sensitive|fixture-session/);
    writeFileSync(file, JSON.stringify({ key: 'wrong', five_hour: { used_percentage: 1 } }));
    expect(await readClaudeUsage(raw, dir)).toBeNull();
    writeFileSync(file, 'x'.repeat(1500));
    expect(await readClaudeUsage(raw, dir)).toBeNull();
  });

  it('coalesces concurrent requests and limits refreshes and failures, even across panes', async () => {
    let now = 1000;
    const query = vi.fn(async () => [{ label: '', weekly: { remaining: 52, resetsAt: null }, fiveHour: { remaining: 4, resetsAt: 3000 } }]);
    const service = new UsageService(query, () => now);
    const read = (refresh = false) => service.read(agent('codex'), refresh);
    const [first, second] = await Promise.all([read(), read(true)]);
    expect(first).toEqual(second);
    expect(query).toHaveBeenCalledTimes(1);
    now += 4000;
    expect((await read(true)).groups[0]!.fiveHour).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
    now += 1000;
    await read();
    expect(query).toHaveBeenCalledTimes(1);
    await read(true);
    expect(query).toHaveBeenCalledTimes(2);
    await service.read(agent('agy'), false);
    expect(query).toHaveBeenCalledTimes(3);
    now += 30_000;
    query.mockRejectedValueOnce(new Error('private error'));
    expect(await read()).toEqual({ groups: [], updatedAt: null });
    await read(true);
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('reads only a fresh Claude snapshot for the requested agent and filters expired windows', async () => {
    const reader = vi.fn(async () => ({ groups: [{ label: '', weekly: { remaining: 90, resetsAt: 1100 } }], updatedAt: 1000 }));
    const query = vi.fn();
    let now = 1001;
    const service = new UsageService(query, () => now, reader);
    expect((await service.read(agent('claude'), false)).groups).toHaveLength(1);
    now = 1100;
    expect((await service.read(agent('claude'), true)).groups).toHaveLength(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('initializes the Codex client before requesting limits and ignores notifications', async () => {
    const shell = join(temp(), 'mock-shell');
    writeFileSync(shell, `#!/bin/sh
[ "$2" = 'exec codex app-server --listen stdio://' ] || exit 1
read -r init
echo "$init" | grep -q '"method":"initialize"' || exit 2
echo '{"id":1,"result":{}}'
read -r ready
read -r query
echo "$ready" | grep -q '"method":"initialized"' || exit 3
echo "$query" | grep -q '"method":"account/rateLimits/read"' || exit 4
echo '{"method":"notification"}'
echo '{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":7}}}}'
`, { mode: 0o700 });
    expect(await queryCli('codex', shell)).toEqual([{ label: '', fiveHour: { remaining: 93, resetsAt: null } }]);
  });

  it('uses only the fixed AGY command, bounds output and stops a stalled helper', async () => {
    const shell = join(temp(), 'mock-shell');
    writeFileSync(shell, `#!/bin/sh
[ "$2" = 'exec agy usage --json' ] || exit 1
echo '{"command":{"data":{"groups":[{"name":"A","buckets":[{"window":"5h","remaining_fraction":0.15}]}]}}}'
`, { mode: 0o700 });
    expect(await queryCli('agy', shell)).toEqual([{ label: 'A', fiveHour: { remaining: 15, resetsAt: null } }]);
    writeFileSync(shell, '#!/bin/sh\nhead -c 300000 /dev/zero\n');
    expect(await queryCli('agy', shell)).toEqual([]);
    writeFileSync(shell, '#!/bin/sh\nsleep 10\n');
    expect(await queryCli('agy', shell, 50)).toEqual([]);
  });

  it('lets the remote helper fix where usage is stored, whatever the session environment says', () => {
    const saved = { usage: process.env.HERDR_WEB_USAGE_DIR, xdg: process.env.XDG_RUNTIME_DIR };
    try {
      process.env.XDG_RUNTIME_DIR = '/session/runtime';
      delete process.env.HERDR_WEB_USAGE_DIR;
      expect(runtimeDir()).toBe('/session/runtime');
      process.env.HERDR_WEB_USAGE_DIR = '/fixed/usage';
      expect(runtimeDir()).toBe('/fixed/usage');
    } finally {
      for (const [key, value] of [['HERDR_WEB_USAGE_DIR', saved.usage], ['XDG_RUNTIME_DIR', saved.xdg]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
