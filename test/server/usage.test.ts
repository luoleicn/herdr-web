import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { agyGroups, claudeAccountGroups, claudeGroups, codexGroups } from '../../src/server/usage/parse.js';
import { readClaudeUsage, readRecentClaudeUsage, runtimeDir, saveClaudeUsage } from '../../src/server/usage/claude.js';
import { usageStore } from '../../src/server/usage/last.js';
import { readCodexLogs, recentUsage } from '../../src/server/usage/recent.js';
import { UsageService } from '../../src/server/usage/service.js';
import type { UsageSnapshot } from '../../src/shared/types.js';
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
    for (const kind of ['codex', 'agy', 'claude'] as const) {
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
    expect(readTaskResult(JSON.stringify({ kind: 'claude', groups: [{ label: 'Model B', notIncluded: true, note: 'private' }] }), 'claude'))
      .toEqual([{ label: 'Model B', notIncluded: true }]);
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

  it('lists each separately limited Claude model with its own weekly limit, and nothing when the account has none', () => {
    const at = '2031-01-01T04:00:00+00:00';
    const base = { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 46, resets_at: at } };
    const account = { label: '', fiveHour: { remaining: 100, resetsAt: null }, weekly: { remaining: 54, resetsAt: Date.parse(at) } };
    expect(claudeAccountGroups({ rate_limits: { ...base, model_scoped: [
      { display_name: 'Fable', utilization: 88, resets_at: at },
      { display_name: 'Used up', utilization: 101, resets_at: at },
      { display_name: ' ', utilization: 5 }, { utilization: 5 }, { display_name: 'No number' }, null,
    ] } })).toEqual([
      account,
      { label: 'Fable', weekly: { remaining: 12, resetsAt: Date.parse(at) } },
      { label: 'Used up', weekly: { remaining: 0, resetsAt: Date.parse(at) } },
    ]);
    for (const model_scoped of [[], null, undefined]) {
      expect(claudeAccountGroups({ subscription_type: 'team', rate_limits: { ...base, model_scoped } })).toEqual([account]);
      // Pro 不含 Fable，说明原因，不留空也不编数值
      expect(claudeAccountGroups({ subscription_type: 'pro', rate_limits: { ...base, model_scoped } }))
        .toEqual([account, { label: 'Fable', notIncluded: true }]);
    }
    expect(claudeAccountGroups({ subscription_type: 'pro', rate_limits: { ...base, model_scoped: [{ display_name: 'Fable', utilization: 5 }] } }))
      .toEqual([account, { label: 'Fable', weekly: { remaining: 95, resetsAt: null } }]);
    expect(claudeAccountGroups({ subscription_type: 'pro', rate_limits: null })).toEqual([]);
  });

  it('does not guess missing, malformed or out of range limits', () => {
    for (const value of [null, 'x', [], 3, { five_hour: { used_percentage: '50' }, seven_day: { used_percentage: 101 } }]) {
      expect(claudeGroups(value)).toEqual([]);
      expect(claudeAccountGroups(value)).toEqual([]);
      expect(claudeAccountGroups({ rate_limits: value })).toEqual([]);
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
    expect((await read(true)).groups[0]!.fiveHour).toEqual({ remaining: null, resetsAt: null });
    expect(query).toHaveBeenCalledTimes(1);
    now += 1000;
    await read();
    expect(query).toHaveBeenCalledTimes(1);
    await read(true);
    expect(query).toHaveBeenCalledTimes(2);
    await service.read(agent('agy'), false);
    expect(query).toHaveBeenCalledTimes(3);
    now += 30_000;
    // 查不到时留着上次的数并说明，不当成新的
    query.mockRejectedValueOnce(new Error('private error'));
    expect(await read(true)).toEqual({
      groups: [{ label: '', weekly: { remaining: 52, resetsAt: null }, fiveHour: { remaining: null, resetsAt: null } }], updatedAt: 6000, state: 'failed',
    });
    await read(true);
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('answers at once with the last numbers while it looks up new ones, without starting a second lookup', async () => {
    let now = 1000;
    let finish = (_: { label: string; weekly: { remaining: number; resetsAt: null } }[]) => {};
    const query = vi.fn(() => new Promise<Parameters<typeof finish>[0]>((resolve) => { finish = resolve; }));
    const group = (remaining: number) => [{ label: '', weekly: { remaining, resetsAt: null } }];
    const service = new UsageService(query, () => now);
    const first = service.read(agent('codex'), false);
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    finish(group(80));
    expect(await first).toEqual({ groups: group(80), updatedAt: 1000 });
    expect(await service.read(agent('codex'), false)).toEqual({ groups: group(80), updatedAt: 1000 });
    now += 60_000;
    expect(await service.read(agent('codex'), false)).toEqual({ groups: group(80), updatedAt: 1000, state: 'updating' });
    const next = service.read(agent('codex'), true);
    await Promise.resolve();
    finish(group(70));
    expect(await next).toEqual({ groups: group(70), updatedAt: 61_000 });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('keeps the last numbers across restarts in a private file and ignores anything else in its place', async () => {
    const dir = temp();
    const groups = [{ label: '', weekly: { remaining: 54, resetsAt: 9_000_000_000 } }, { label: 'Fable', notIncluded: true as const }];
    const service = () => new UsageService(vi.fn(async () => groups), () => 2000, async () => null, usageStore(dir));
    expect(await service().read(agent('claude'), false)).toEqual({ groups, updatedAt: 2000 });
    const file = join(dir, 'herdr-web-usage-last-claude');
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['herdr-web-usage-last-claude']));
    const first = statSync(file).ino;
    expect(await service().read(agent('claude'), false)).toEqual({ groups, updatedAt: 2000, state: 'updating' });
    // 后台又查了一次并换上新文件，等它换完再动这个文件
    await vi.waitFor(() => expect(statSync(file).ino).not.toBe(first));
    await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['herdr-web-usage-last-claude']));

    const store = usageStore(dir);
    const good = readFileSync(file, 'utf8');
    for (const bad of ['', 'x'.repeat(9000), good.replace('claude', 'codex'), good.replace('2000', '"now"'), good.replace('54', '540')]) {
      writeFileSync(file, bad);
      expect(await store.load('claude')).toBeNull();
    }
    writeFileSync(file, good);
    expect(await store.load('claude')).toEqual({ groups, updatedAt: 2000 });
    chmodSync(file, 0o644);
    expect(await store.load('claude')).toBeNull();
    chmodSync(file, 0o600);
    symlinkSync(file, join(dir, 'herdr-web-usage-last-codex'));
    expect(await store.load('codex')).toBeNull();
  });

  it('drops old numbers once their period is over, even when no reset time was given', async () => {
    let now = 1000;
    const query = vi.fn(async () => [{ label: '', fiveHour: { remaining: 100, resetsAt: null }, weekly: { remaining: 9, resetsAt: null } }]);
    const service = new UsageService(query, () => now);
    await service.read(agent('codex'), false);
    query.mockResolvedValue([]);
    now += 6 * 3600_000;
    expect(await service.read(agent('codex'), true)).toMatchObject({
      groups: [{ fiveHour: { remaining: null }, weekly: { remaining: 9, stale: true } }], state: 'failed',
    });
    now += 7 * 24 * 3600_000;
    expect(await service.read(agent('codex'), true)).toEqual({ groups: [], updatedAt: null });
  });

  it('falls back to a fresh Claude snapshot for the requested agent and filters expired windows', async () => {
    const reader = vi.fn(async () => ({ groups: [{ label: '', weekly: { remaining: 90, resetsAt: 1100 } }], updatedAt: 1000 }));
    const query = vi.fn(async () => []);
    let now = 1001;
    const service = new UsageService(query, () => now, reader);
    expect(await service.read(agent('claude'), false)).toMatchObject({ groups: [{ weekly: { remaining: 90 } }], source: 'statusline' });
    now = 1100;
    expect((await service.read(agent('claude'), true)).groups).toHaveLength(0);
  });

  it('shows the Claude account limits unless the pane is signed in to another account', async () => {
    const day = 24 * 3600_000;
    const live = [
      { label: '', weekly: { remaining: 54, resetsAt: 5 * day } },
      { label: 'Fable', weekly: { remaining: 12, resetsAt: 5 * day } },
    ];
    let resetsAt: number | null = 5 * day + 900;
    let updatedAt = 1000;
    const reader = vi.fn(async () => ({ groups: [{ label: '', weekly: { remaining: 60, resetsAt } }], updatedAt }));
    const query = vi.fn(async () => live);
    let now = 2000;
    const service = new UsageService(query, () => now, reader);
    const read = (refresh = false) => service.read(agent('claude'), refresh);
    // 第一次还没查过：先给状态栏快照
    expect(await read()).toMatchObject({ groups: [{ weekly: { remaining: 60 } }], source: 'statusline', state: 'updating' });
    expect(await read(true)).toEqual({ groups: live, updatedAt: 2000 });
    resetsAt = 3 * day;
    expect(await read()).toEqual({ groups: [{ label: '', weekly: { remaining: 60, resetsAt } }], updatedAt: 1000, source: 'statusline' });
    resetsAt = null;
    expect((await read()).groups).toEqual(live);
    reader.mockRejectedValueOnce(new Error('no snapshot'));
    expect((await read()).groups).toEqual(live);
    expect(query).toHaveBeenCalledExactlyOnceWith('claude');
    query.mockResolvedValue([]);
    now = 20_000;
    expect(await read(true)).toEqual({ groups: live, updatedAt: 2000, state: 'failed' });
  });

  it('opens with the newest numbers already on the machine and marks the rest as old', async () => {
    const hour = 3600_000;
    const day = 24 * hour;
    let now = 10 * hour;
    const week = 5 * day;
    const main = (five: number | null, weekly: number, updatedAt: number, resetsAt = week) => ({
      groups: [{ label: '', ...(five !== null && { fiveHour: { remaining: five, resetsAt: 14 * hour } }), weekly: { remaining: weekly, resetsAt } }], updatedAt,
    });
    const last = {
      groups: [
        { label: '', fiveHour: { remaining: 96, resetsAt: 9 * hour }, weekly: { remaining: 45, resetsAt: week } },
        { label: 'Fable', weekly: { remaining: 7, resetsAt: week } },
      ], updatedAt: 6 * hour,
    };
    const store = { load: async () => last, save: async () => {} };
    let own = main(97, 46, 8 * hour);
    let recent = [main(95, 43, now - 2000), main(12, 3, now - 1000, 3 * day)];
    const query = vi.fn(async () => [] as UsageSnapshot['groups']);
    const service = new UsageService(query, () => now, async () => own, store, async () => recent);
    const read = (refresh = false) => service.read(agent('claude'), refresh);
    // 同一账号里别的对话刚存下的数最新；另一个账号的不用；Fable 只有上次查到的
    expect(await read()).toEqual({
      groups: [
        { label: '', fiveHour: { remaining: 95, resetsAt: 14 * hour }, weekly: { remaining: 43, resetsAt: week } },
        { label: 'Fable', weekly: { remaining: 7, resetsAt: week, stale: true } },
      ], updatedAt: now - 2000, state: 'updating',
    });
    // 状态栏重画时把旧数又存了一遍：时间新，但剩余更多，不采用
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    own = main(97, 48, now - 500);
    recent = [];
    expect((await read()).groups[0]).toEqual({
      label: '', fiveHour: { remaining: 97, resetsAt: 14 * hour }, weekly: { remaining: 45, resetsAt: week, stale: true },
    });
    // 只差取整的 1 个点，说明之前的数仍然对
    own = main(97, 46, now - 500);
    expect((await read()).groups[0]!.weekly).toEqual({ remaining: 45, resetsAt: week });
    // 没有更新的数：过了重置时间的那项不再给旧数
    own = main(null, 46, 5 * hour);
    expect((await read()).groups[0]).toEqual({
      label: '', fiveHour: { remaining: null, resetsAt: null }, weekly: { remaining: 45, resetsAt: week, stale: true },
    });
    // 刚查到的最准，哪怕剩余变多了
    now += 6000;
    query.mockResolvedValue(main(99, 80, 0).groups);
    own = main(95, 43, now - 1);
    expect(await read(true)).toEqual({ groups: main(99, 80, 0).groups, updatedAt: now });
  });

  it('reads the limits Codex left in its most recent logs', async () => {
    const dir = temp();
    const event = (timestamp: string, rate_limits: unknown) => JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', rate_limits } });
    const limits = (used_percent: number, limit_id = 'codex') => ({ limit_id, primary: { used_percent, window_minutes: 10080, resets_at: 2_000_000_000 }, secondary: null });
    const log = (name: string, lines: string[], age: number) => {
      const path = join(dir, name);
      writeFileSync(path, lines.join('\n') + '\n');
      utimesSync(path, 1_900_000_000 - age, 1_900_000_000 - age);
      return path;
    };
    const time = '2027-01-01T00:00:00.000Z';
    const paths = [
      log('old.jsonl', [event(time, limits(1))], 30),
      log('new.jsonl', [event('2026-12-31T00:00:00.000Z', limits(10)), event(time, limits(15)), event(time, limits(90, 'other')), event(time, null), '{"type":"other"}'], 10),
      log('none.jsonl', ['{"type":"other"}'], 20),
      join(dir, 'missing.jsonl'),
    ];
    const found = [{ groups: [{ label: '', weekly: { remaining: 85, resetsAt: 2_000_000_000_000 } }], updatedAt: Date.parse(time) }];
    expect(await readCodexLogs(paths)).toEqual(found);
    const running = new Map([...paths, join(temp(), 'outside.jsonl')].map((path) => [path, 'w1:p1']));
    const recent = recentUsage(dir, async () => ({ running }));
    expect(await recent('codex')).toEqual(found);
    expect(await recent('agy')).toEqual([]);
  });

  it('lists the latest Claude status line numbers without their sessions', async () => {
    const dir = temp();
    for (const [i, used] of [30, 40].entries()) {
      await saveClaudeUsage({ session_id: `fixture-${i}`, rate_limits: { seven_day: { used_percentage: used, resets_at: 2_000_000_000 } } }, dir);
    }
    writeFileSync(join(dir, 'herdr-web-usage-last-claude'), '{}', { mode: 0o600 });
    writeFileSync(join(dir, 'herdr-web-usage-zz'), '{}', { mode: 0o600 });
    const found = await readRecentClaudeUsage(dir);
    expect(found.map((s) => s.groups[0]!.weekly!.remaining).sort()).toEqual([60, 70]);
    expect(JSON.stringify(found)).not.toContain('fixture');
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

  it('asks Claude Code for limits only, ignores other output and lets it exit by itself', async () => {
    const dir = temp();
    const shell = join(dir, 'mock-shell');
    const script = (reply: string) => writeFileSync(shell, `#!/bin/sh
case "$2" in 'exec claude -p --safe-mode '*'--no-session-persistence '*) ;; *) exit 1 ;; esac
[ "$DISABLE_TELEMETRY" = 1 ] || exit 3
read -r query
echo "$query" | grep -q '"subtype":"get_usage"' || exit 2
echo 'login shell noise'
echo '{"type":"system","subtype":"init"}'
echo '${reply}'
while read -r more; do echo "$more" >> '${dir}/extra'; done
echo done > '${dir}/exited'
`, { mode: 0o700 });
    script('{"type":"control_response","response":{"subtype":"success","request_id":"usage","response":{"rate_limits":{"seven_day":{"utilization":46},"model_scoped":[{"display_name":"Fable","utilization":88}]}}}}');
    expect(await queryCli('claude', shell)).toEqual([
      { label: '', weekly: { remaining: 54, resetsAt: null } }, { label: 'Fable', weekly: { remaining: 12, resetsAt: null } },
    ]);
    await vi.waitFor(() => expect(readdirSync(dir)).toContain('exited'), 3000);
    expect(readdirSync(dir)).not.toContain('extra');
    script('{"type":"control_response","response":{"subtype":"error","request_id":"usage","error":"unsupported"}}');
    expect(await queryCli('claude', shell)).toEqual([]);
    writeFileSync(shell, '#!/bin/sh\nexit 1\n');
    expect(await queryCli('claude', shell)).toEqual([]);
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
