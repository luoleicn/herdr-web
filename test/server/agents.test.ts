import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RECENTLY_DONE_MS } from '../../src/server/agents/completion.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { prompt, reply, toolResult, toolUse } from '../helpers/claudeGen.js';

let fake: FakeHerdr | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

function agent(p: Partial<RawAgent> & { pane_id: string }): RawAgent {
  return {
    workspace_id: p.pane_id.split(':')[0]!,
    tab_id: `${p.pane_id.split(':')[0]}:t1`,
    agent: 'claude',
    agent_status: 'idle',
    cwd: '/repo/my-project',
    revision: 1,
    state_change_seq: 1,
    ...p,
  };
}

interface Setup {
  agents: RawAgent[];
  protocol?: number;
  screen?: string;
}

const clock = { now: 1_800_000_000_000 };

async function setup(s: Setup) {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-proj-'));
  mkdirSync(join(projects, '-repo-my-project'));
  writeFileSync(
    join(projects, '-repo-my-project', 'sess-chat.jsonl'),
    [prompt('跑测试'), reply('214 个测试全部通过，详见报告')].join('\n') + '\n',
  );
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const state = { agents: s.agents, protocol: s.protocol ?? 22, agentList: null as unknown };
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: state.protocol } }),
    'workspace.list': () => ({
      type: 'workspace_list',
      workspaces: [
        { workspace_id: 'w2', number: 2, label: 'infra' },
        { workspace_id: 'w1', number: 1, label: 'my-project' },
      ],
    }),
    'agent.list': () => state.agentList ?? { type: 'agent_list', agents: state.agents },
    'pane.read': () => ({
      type: 'pane_read',
      read: { text: s.screen ?? 'make all\nbuild ok\n\n', revision: 1, truncated: false },
    }),
    'pane.process_info': () => ({ process_info: { foreground_processes: [] } }),
  });
  config.herdr.socket = fake.socketPath;
  const svc = new AgentService({
    herdr: new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 }),
    config,
    dialogParser: () => ({ title: '需要你确认', detail: 'rm -rf dist\n更多', options: [] }),
    now: () => clock.now,
  });
  return { svc, state, config };
}

const sess = (value: string) => ({ agent: 'claude', kind: 'id' as const, value });
const stamped = (record: string, at: number) => JSON.stringify({ ...JSON.parse(record), timestamp: new Date(at).toISOString() });

describe('AgentService', () => {
  it('maps live agent panes to their transcript files', async () => {
    const { svc, config } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1', agent_session: sess('sess-chat') }),
        agent({ pane_id: 'w1:p2', agent: 'codex', cwd: '/repo/p' }),
        agent({ pane_id: 'w1:p3', agent: 'codex', cwd: '/repo/p' }),
        agent({ pane_id: 'w1:p4', agent: 'agy', cwd: '/repo/p' }),
      ],
    });
    const { running, unconfirmed } = await svc.liveTranscripts();
    const file = realpathSync(join(config.paths.claudeProjects, '-repo-my-project', 'sess-chat.jsonl'));
    expect([...running]).toEqual([[file, 'w1:p1']]);
    expect(unconfirmed).toEqual([
      { paneId: 'w1:p2', kind: 'codex', cwd: '/repo/p' },
      { paneId: 'w1:p3', kind: 'codex', cwd: '/repo/p' },
    ]);
  });

  it('groups and sorts across all 5 priority tiers', async () => {
    const { svc, config } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1', agent_status: 'idle' }),
        agent({ pane_id: 'w1:p2', agent_status: 'blocked' }),
        agent({ pane_id: 'w1:p3', agent_status: 'working' }),
        agent({ pane_id: 'w1:p4', agent_status: 'done', completion_seq: 5, agent_session: sess('sess-recent') }),
        agent({ pane_id: 'w1:p5', agent_status: 'unknown', agent_session: sess('sess-unknown') }),
        agent({ pane_id: 'w2:p1', agent_status: 'idle' }),
      ],
    });
    const recent = join(config.paths.claudeProjects, '-repo-my-project', 'sess-recent.jsonl');
    writeFileSync(recent, [prompt('跑测试'), stamped(reply('完成'), clock.now - 2 * 60_000)].join('\n') + '\n');
    const unk = join(config.paths.claudeProjects, '-repo-my-project', 'sess-unknown.jsonl');
    writeFileSync(unk, [prompt('旧任务'), reply('好')].join('\n') + '\n');
    utimesSync(unk, clock.now / 1000, clock.now / 1000);

    const snap = await svc.list();
    expect(snap.herdr).toBe('ok');
    expect(snap.displayName).toBe('my-workstation');
    expect(snap.groups.map((g) => g.label)).toEqual(['my-project', 'infra']);
    expect(snap.groups[0]!.agents.map((a) => a.paneId)).toEqual(['w1:p2', 'w1:p4', 'w1:p3', 'w1:p1', 'w1:p5']);
    expect(snap.groups[0]!.agents[1]!.recentlyDone).toBe(true);
  });

  it('orders each tier by its own timestamp, newest first', async () => {
    const chat = (pane: string, session: string, status: RawAgent['agent_status'] = 'idle', seq = 1, completion?: number) =>
      agent({ pane_id: pane, agent_status: status, state_change_seq: seq, ...(completion ? { completion_seq: completion } : {}), agent_session: sess(session) });
    const { svc, state, config } = await setup({
      agents: [
        chat('w1:p1', 'sess-old'),
        chat('w1:p2', 'sess-new'),
        chat('w1:p3', 'sess-first'),
        chat('w1:pA', 'sess-second'),
        agent({ pane_id: 'w1:p4', agent_status: 'working' }),
        agent({ pane_id: 'w1:p5', agent_status: 'blocked' }),
        agent({ pane_id: 'w1:p6', agent_status: 'blocked' }),
      ],
    });
    const written = (session: string, at: number, record = stamped(prompt('合成任务'), at)) => {
      const file = join(config.paths.claudeProjects, '-repo-my-project', `${session}.jsonl`);
      writeFileSync(file, record + '\n');
      utimesSync(file, at / 1000, at / 1000);
      return file;
    };
    const promptAt = (iso: string) => JSON.stringify({
      type: 'user', uuid: `u-${iso}`, timestamp: iso, isSidechain: false, message: { role: 'user', content: '合成任务' },
    });
    written('sess-old', clock.now - 50_000);
    written('sess-new', clock.now - 10_000);
    const firstFile = written('sess-first', clock.now - 60_000, promptAt('2026-12-05T06:01:00.000Z'));
    written('sess-second', clock.now - 60_000, promptAt('2026-12-05T06:02:00.000Z'));
    const order = async () => (await svc.list()).groups[0]!.agents.map((a) => a.paneId);
    await order();
    // p5 enters blocked again later than p6, so p5 sorts ahead of p6
    clock.now += 1000;
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p5' ? { ...a, state_change_seq: 2 } : a));
    await order();
    // p3 and pA start working; p4 has no prompt/observed start time so falls to the back of working
    clock.now += 1000;
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p3' ? { ...a, agent_status: 'working', state_change_seq: 2 } : a));
    await order();
    clock.now += 1000;
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:pA' ? { ...a, agent_status: 'working', state_change_seq: 2 } : a));
    await order();
    // p3 keeps writing replies: its file mtime is newest, but its turn started earlier than pA
    appendFileSync(firstFile, reply('继续输出') + '\n');
    utimesSync(firstFile, (clock.now + 5000) / 1000, (clock.now + 5000) / 1000);
    expect(await order()).toEqual(['w1:p5', 'w1:p6', 'w1:pA', 'w1:p3', 'w1:p4', 'w1:p2', 'w1:p1']);
  });

  it('breaks ties by pane creation order, reading herdr pane numbers as base 36', async () => {
    const { svc } = await setup({
      agents: ['w1:pB', 'w1:p10', 'w1:p2', 'w1:pA'].map((pane_id) => agent({ pane_id })),
    });
    expect((await svc.list()).groups[0]!.agents.map((a) => a.paneId)).toEqual(['w1:p2', 'w1:pA', 'w1:pB', 'w1:p10']);
  });

  it('title and cwdName', async () => {
    const { svc } = await setup({
      agents: [agent({ pane_id: 'w1:p1', terminal_title_stripped: '修复登录页布局错位' }), agent({ pane_id: 'w1:p2' })],
    });
    const [a, b] = (await svc.list()).groups[0]!.agents;
    expect(a!.title).toBe('修复登录页布局错位');
    expect(b!.title).toBe('claude');
    expect(a!.cwdName).toBe('my-project');
  });

  describe('this turn of a running agent', () => {
    const transcript = (config: { paths: { claudeProjects: string } }, name: string, records: string[]) => {
      const f = join(config.paths.claudeProjects, '-repo-my-project', `${name}.jsonl`);
      writeFileSync(f, records.map((r) => `${r}\n`).join(''));
      return f;
    };
    const card = async (svc: AgentService) => (await svc.list()).groups[0]!.agents[0]!;

    it('running agents report this turn', async () => {
      const { svc, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_status: 'working', agent_session: sess('sess-run') })] });
      const p = prompt('跑测试');
      transcript(config, 'sess-run', [p, toolUse('t1', 'npm test'), toolResult('t1', 'ok'), toolUse('t2', 'npm run build')]);
      const c = await card(svc);
      expect(c.turn).toEqual({ steps: 2, startedAt: Date.parse((JSON.parse(p) as { timestamp: string }).timestamp) });
      expect(c.preview).toBe('Bash · npm run build');
    });

    it('steps grow as the transcript grows', async () => {
      const { svc, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_status: 'working', agent_session: sess('sess-run') })] });
      const f = transcript(config, 'sess-run', [prompt('跑测试'), toolUse('t1', 'npm test'), toolResult('t1', 'ok'), toolUse('t2', 'npm run build')]);
      expect((await card(svc)).turn?.steps).toBe(2);
      appendFileSync(f, `${toolUse('t3', 'npm run lint')}\n`);
      const latest = await card(svc);
      expect(latest.turn?.steps).toBe(3);
      expect(latest.preview).toBe('Bash · npm run lint');
    });

    it('other agents have no turn', async () => {
      const { svc } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_session: sess('sess-chat') })] });
      const c = await card(svc);
      expect(c.turn).toBeUndefined();
      expect(c.preview).toBe('214 个测试全部通过，详见报告');
    });

    /** 一轮里一步一步往后读，直到开头已经不在最近 2 MiB 里。 */
    async function longTurn(svc: AgentService, f: string) {
      for (let i = 0; i < 3; i++) {
        appendFileSync(f, `${reply('x'.repeat(900 * 1024))}\n`);
        await card(svc);
      }
      appendFileSync(f, `${toolUse('t2', 'npm run build')}\n`);
      expect((await card(svc)).turn?.steps).toBe(2);
    }

    it('keeps counting a long turn across the periodic herdr check', async () => {
      const { svc, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_status: 'working', agent_session: sess('sess-run') })] });
      const f = transcript(config, 'sess-run', [prompt('跑测试'), toolUse('t1', 'npm test')]);
      await longTurn(svc, f);
      clock.now += 61_000;
      expect((await card(svc)).turn?.steps).toBe(2);
    });

    it('keeps the count of a long turn through a confirmation prompt', async () => {
      const { svc, state, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_status: 'working', agent_session: sess('sess-run') })] });
      const f = transcript(config, 'sess-run', [prompt('跑测试'), toolUse('t1', 'npm test')]);
      await longTurn(svc, f);
      state.agents = state.agents.map((a) => ({ ...a, agent_status: 'blocked', state_change_seq: 2 }));
      expect((await card(svc)).turn).toBeUndefined();
      state.agents = state.agents.map((a) => ({ ...a, agent_status: 'working', state_change_seq: 3 }));
      expect((await card(svc)).turn?.steps).toBe(2);
    });

    it('falls back to the observed start when the prompt is out of reach', async () => {
      const { svc, state, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_session: sess('sess-np') })] });
      transcript(config, 'sess-np', [reply('接着做'), toolUse('t1', 'ls')]);
      expect((await card(svc)).turn).toBeUndefined();
      clock.now += 60_000;
      state.agents = state.agents.map((a) => ({ ...a, agent_status: 'working', state_change_seq: 2 }));
      expect((await card(svc)).turn).toEqual({ steps: null, startedAt: clock.now });
    });
  });

  it('preview', async () => {
    const { svc } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1', agent_status: 'blocked' }),
        agent({ pane_id: 'w1:p2', agent_session: sess('sess-chat') }),
        agent({ pane_id: 'w1:p3', agent: 'aider' }),
      ],
    });
    const byId = Object.fromEntries((await svc.list()).groups[0]!.agents.map((a) => [a.paneId, a]));
    expect(byId['w1:p1']!.preview).toBe('rm -rf dist');
    expect(byId['w1:p2']!.preview).toBe('214 个测试全部通过，详见报告');
    expect(byId['w1:p3']!.preview).toBe('build ok');
  });

  it('marks recentlyDone for 10 minutes across done/idle and exits on expiry, new work, blocked, or session switch', async () => {
    const { svc, state, config } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1', terminal_id: 'term-1', agent_status: 'done', completion_seq: 5, agent_session: sess('sess-a') }),
        agent({ pane_id: 'w1:p2', terminal_id: 'term-2', agent_status: 'idle', completion_seq: 2, agent_session: sess('sess-b') }),
        agent({ pane_id: 'w1:p3', terminal_id: 'term-3', agent_status: 'done', completion_seq: 3 }),
      ],
    });
    const writeAt = (name: string, at: number) => {
      const f = join(config.paths.claudeProjects, '-repo-my-project', `${name}.jsonl`);
      writeFileSync(f, [stamped(prompt('任务'), at - 1000), stamped(reply('完成'), at)].join('\n') + '\n');
      // 文件时间统一设为现在，完成顺序和过期必须取决于实际回复。
      utimesSync(f, clock.now / 1000, clock.now / 1000);
    };
    writeAt('sess-a', clock.now - 8 * 60_000);
    writeAt('sess-b', clock.now - 2 * 60_000);
    writeAt('sess-c', clock.now - 1 * 60_000);

    // Cold start: p2 (2m ago, idle) and p1 (8m ago, done) are recentlyDone sorted newest-first;
    // p3 has no transcript so cold start cannot know its completion time.
    const first = (await svc.list()).groups[0]!.agents;
    expect(first.map((a) => [a.paneId, a.recentlyDone])).toEqual([
      ['w1:p2', true],
      ['w1:p1', true],
      ['w1:p3', false],
    ]);

    // Desktop viewing (done -> idle without changing completion_seq) keeps recentlyDone intact.
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p1' ? { ...a, agent_status: 'idle' } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p1')!.recentlyDone).toBe(true);

    // Live completion on a terminal-only pane (p3) enters recentlyDone immediately.
    clock.now += 60_000;
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p3' ? { ...a, completion_seq: 4 } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p3')!.recentlyDone).toBe(true);

    // Switching p2 to another session without a new completion_seq exits recentlyDone immediately.
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p2' ? { ...a, agent_session: sess('sess-c') } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p2')!.recentlyDone).toBe(false);

    // Entering working or blocked exits recentlyDone, and returning to idle without a new completion_seq stays exited.
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p3' ? { ...a, agent_status: 'working', state_change_seq: 2 } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p3')!.recentlyDone).toBe(false);
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p3' ? { ...a, agent_status: 'idle', state_change_seq: 3 } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p3')!.recentlyDone).toBe(false);

    // After 10 minutes elapse since sess-a's completion (was 8m + 1m + 2m = 11m > 10m), p1 expires.
    clock.now += 2 * 60_000;
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p1')!.recentlyDone).toBe(false);

    // Terminal-only completion after a >10m polling gap is not falsely marked recentlyDone.
    clock.now += RECENTLY_DONE_MS + 60_000;
    state.agents = state.agents.map((a) => (a.pane_id === 'w1:p3' ? { ...a, completion_seq: 5 } : a));
    expect((await svc.list()).groups[0]!.agents.find((a) => a.paneId === 'w1:p3')!.recentlyDone).toBe(false);
  });

  it('chatMode', async () => {
    const { svc } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1', agent_session: sess('sess-chat') }),
        agent({ pane_id: 'w1:p2', agent_session: sess('sess-missing') }),
      ],
    });
    const [a, b] = (await svc.list()).groups[0]!.agents;
    expect(a!.chatMode).toBe('chat');
    expect(b!.chatMode).toBe('terminal');
    const r = await svc.resolve('w1:p2');
    expect(r?.transcript).toEqual({ format: null, reason: 'noConversation' });
    expect(await svc.resolve('w1:p9')).toBeNull();
  });

  it('a Claude that has not reported a session has no transcript', async () => {
    const { svc } = await setup({ agents: [agent({ pane_id: 'w1:p1' })] });
    expect((await svc.resolve('w1:p1'))?.transcript).toEqual({ format: null, reason: 'claudeMissing' });
  });

  it('a reported Claude transcript path outside the projects directory is missing, not pending', async () => {
    const { svc } = await setup({
      agents: [agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'path', value: '/elsewhere/sess-new.jsonl' } })],
    });
    expect((await svc.resolve('w1:p1'))?.transcript).toEqual({ format: null, reason: 'claudeMissing' });
  });

  it('a new Claude switches to chat soon after its first message is written', async () => {
    const { svc, config } = await setup({ agents: [agent({ pane_id: 'w1:p1', agent_session: sess('sess-new') })] });
    expect((await svc.list()).groups[0]!.agents[0]!.chatMode).toBe('terminal');
    writeFileSync(join(config.paths.claudeProjects, '-repo-my-project', 'sess-new.jsonl'), prompt('你好') + '\n');
    clock.now += 2_000;
    expect((await svc.list()).groups[0]!.agents[0]!.chatMode).toBe('chat');
  });

  it('reports unavailable then recovers', async () => {
    const { svc } = await setup({ agents: [agent({ pane_id: 'w1:p1' })] });
    const path = fake!.socketPath;
    const handlers = fake!;
    await handlers.close();
    expect(await svc.list()).toEqual({ herdr: 'unavailable', displayName: 'my-workstation', groups: [] });
    fake = await startFakeHerdr(
      {
        'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
        'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
        'agent.list': () => ({ type: 'agent_list', agents: [agent({ pane_id: 'w1:p1' })] }),
      },
      path,
    );
    expect((await svc.list()).herdr).toBe('ok');
  });

  it('reports incompatible', async () => {
    const { svc } = await setup({ agents: [], protocol: 23 });
    expect((await svc.list()).herdr).toBe('incompatible');
  });

  it('never focuses', async () => {
    const { svc } = await setup({
      agents: [agent({ pane_id: 'w1:p1', agent_status: 'blocked' }), agent({ pane_id: 'w1:p2', agent: 'codex' })],
    });
    await svc.list();
    await svc.resolve('w1:p2');
    expect(fake!.calls.some((c) => c.method.endsWith('.focus'))).toBe(false);
  });

  it('re-checks the protocol periodically', async () => {
    const { svc, state } = await setup({ agents: [agent({ pane_id: 'w1:p1' })] });
    expect((await svc.list()).herdr).toBe('ok');
    state.protocol = 23;
    clock.now += 30_000;
    expect((await svc.list()).herdr).toBe('ok');
    clock.now += 31_000;
    expect((await svc.list()).herdr).toBe('incompatible');
    state.protocol = 22;
    clock.now += 61_000;
    expect((await svc.list()).herdr).toBe('ok');
  });

  it('treats malformed herdr answers as incompatible instead of throwing', async () => {
    const { svc, state } = await setup({ agents: [agent({ pane_id: 'w1:p1' })] });
    state.agentList = { type: 'agent_list', agents: 'oops' };
    expect((await svc.list()).herdr).toBe('incompatible');
  });

  it('ignores panes without an agent and tolerates null cwd', async () => {
    const { svc } = await setup({
      agents: [
        agent({ pane_id: 'w1:p1' }),
        { ...agent({ pane_id: 'w1:p2' }), agent: null } as unknown as RawAgent,
        { ...agent({ pane_id: 'w1:p3' }), cwd: null } as unknown as RawAgent,
      ],
    });
    const ids = (await svc.list()).groups[0]!.agents.map((a) => a.paneId);
    expect(ids).toEqual(['w1:p1', 'w1:p3']);
    expect(await svc.getRaw('w1:p2')).toBeNull();
  });
});
