import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { checkCodexHook } from '../../src/server/herdr/codex-hook.js';
import { startFakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { AgentService } from '../../src/server/agents/service.js';
import { SeenStore } from '../../src/server/agents/seen.js';
import type { RawAgent } from '../../src/server/herdr/types.js';

const script = resolve(import.meta.dirname, '../../integrations/codex/herdr-agent-state.sh');

async function report(socket: string, pane: string, id: string, source: string, inherited?: string) {
  const child = spawn('sh', [script, 'session'], {
    env: { PATH: process.env.PATH, HERDR_ENV: '1', HERDR_SOCKET_PATH: socket, HERDR_PANE_ID: pane, CODEX_THREAD_ID: inherited },
    stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
  });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({
    hook_event_name: 'SessionStart', session_id: id, transcript_path: '/synthetic/transcript.jsonl', source,
  }));
  expect((await closed)[0]).toBe(0);
}

describe('Codex SessionStart integration', () => {
  it('invalidates the old chat and write target while a native report and a new pane title disagree', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const home = await mkdtemp(join(tmpdir(), 'hw-hook-'));
    const config = testConfig();
    const root = config.paths.codexSessions = join(home, 'sessions');
    const now = new Date();
    const day = join(root, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
    await mkdir(day, { recursive: true });
    const pane: RawAgent = {
      pane_id: 'pane', workspace_id: 'ws', tab_id: 'tab', agent: 'codex', agent_status: 'idle',
      cwd: '/fixture/project', revision: 1, state_change_seq: 0,
      agent_session: { agent: 'codex', kind: 'id', value: 'first' },
    };
    const fake = await startFakeHerdr({ 'agent.list': () => ({ agents: [pane] }),
      'pane.process_info': () => ({ process_info: { foreground_processes: [{ name: 'codex', pid: 7 }] } }) });
    const db = new DatabaseSync(join(home, 'state_5.sqlite'));
    try {
      db.exec('CREATE TABLE threads(id, name, rollout_path, thread_source, archived, cwd, recency_at_ms);' +
        'CREATE INDEX idx_threads_archived_cwd_recency_at_ms ON threads(archived, cwd, recency_at_ms DESC, id DESC)');
      for (const id of ['first', 'second']) {
        const path = join(day, `rollout-fixture-${id}.jsonl`);
        await writeFile(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: pane.cwd, thread_source: 'user' } }) + '\n');
        db.prepare("INSERT INTO threads VALUES (?, ?, ?, 'user', 0, ?, 1)").run(id, id, path, pane.cwd);
      }
      const agents = new AgentService({ herdr: new HerdrClient({ socketPath: fake.socketPath }), config,
        seen: new SeenStore(join(home, 'seen.json')), procStart: async () => 1000 });
      const initial = await agents.resolve('pane', true);
      expect(initial?.transcript.format).toBe('codex');
      expect(initial?.agentId).toBeTruthy();
      pane.terminal_title_stripped = 'second | project';
      expect(await agents.identity(pane)).toBeNull();
      expect(await agents.resolve('pane', true)).toMatchObject({ transcript: { format: null }, agentId: null });
      pane.agent_session!.value = 'second';
      const switched = await agents.resolve('pane', true);
      expect(switched?.transcript).toMatchObject({ format: 'codex', path: join(day, 'rollout-fixture-second.jsonl') });
      expect(switched?.agentId).toBeTruthy();
      expect(switched?.agentId).not.toBe(initial?.agentId);
    } finally {
      db.close();
      await fake.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('reports the native session to its own pane on startup and resume', async () => {
    const refs = new Map<string, string>();
    const fake = await startFakeHerdr({
      'pane.report_agent_session': p => {
        refs.set(p.pane_id, p.agent_session_id);
        return {};
      },
      'agent.list': () => ({ agents: [...refs].map(([pane_id, value]) => ({
        pane_id, workspace_id: 'fixture', cwd: '/synthetic', agent: 'codex',
        agent_session: { agent: 'codex', kind: 'id', value },
      })) }),
    });
    try {
      await report(fake.socketPath, 'fixture-pane-a', 'fixture-first', 'startup');
      await report(fake.socketPath, 'fixture-pane-b', 'fixture-second', 'startup');
      await report(fake.socketPath, 'fixture-pane-a', 'fixture-nested', 'startup', 'fixture-first');
      expect(refs.get('fixture-pane-a')).toBe('fixture-first');
      const messages: string[] = [];
      const client = new HerdrClient({ socketPath: fake.socketPath });
      let step = 0;
      expect(await checkCodexHook(client, msg => messages.push(msg), async () => {
        if (++step === 1) await report(fake.socketPath, 'fixture-pane-a', 'fixture-new', 'startup');
        else await report(fake.socketPath, 'fixture-pane-a', 'fixture-first', 'resume');
      })).toBe(0);
      const reports = fake.calls.filter(c => c.method === 'pane.report_agent_session');
      expect(reports).toHaveLength(4);
      expect(reports.at(-1)?.params).toEqual({
        pane_id: 'fixture-pane-a', agent_session_id: 'fixture-first', agent: 'codex',
        source: 'herdr:codex', seq: expect.any(Number), session_start_source: 'resume',
      });
      expect(messages.join('')).toContain('2/2');
      expect(messages.join('')).not.toContain('fixture');
      expect(await checkCodexHook(client, () => {}, async () => {})).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it('reports missing native references even if title matching could succeed', async () => {
    const fake = await startFakeHerdr({
      'agent.list': () => ({ agents: [{ pane_id: 'fixture-pane', workspace_id: 'fixture', agent: 'codex',
        terminal_title_stripped: 'Fixture | project' }] }),
    });
    try {
      const messages: string[] = [];
      expect(await checkCodexHook(new HerdrClient({ socketPath: fake.socketPath }), s => messages.push(s))).toBe(1);
      expect(messages.join('')).toContain('0/1');
    } finally {
      await fake.close();
    }
  });
});
