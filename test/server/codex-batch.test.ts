import { it, expect, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentService } from '../../src/server/agents/service.js';
import type { HerdrClient } from '../../src/server/herdr/client.js';
import { testConfig } from '../helpers/config.js';

function fixture() {
  const config = testConfig();
  const root = mkdtempSync(join(tmpdir(), 'hw-batch-'));
  config.paths.codexSessions = join(root, 'sessions');
  mkdirSync(config.paths.codexSessions);
  const writer = new DatabaseSync(join(root, 'state_1.sqlite'));
  writer.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd, rollout_path, thread_source, archived, recency_at_ms)');
  const add = writer.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, 1)');
  const prompts = ['Explain this example in detail', 'Create a synthetic test'];
  const agents = Array.from({ length: 12 }, (_, i) => {
    const id = '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
    const path = join(config.paths.codexSessions, 'fixture-' + i + '.jsonl');
    const cwd = '/example/' + i;
    const records = [
      { type: 'session_meta', payload: { id: i === 4 ? 'other' : id, cwd } },
      ...prompts.map((text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } })),
    ];
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    add.run(id, cwd, path, i === 3 ? 'review' : 'user');
    const title = i === 1 ? id.slice(0, 29) + '...' : i === 5 ? '' : id;
    return { agent: 'codex', pane_id: 'w1:p' + i, terminal_id: 't' + i, workspace_id: 'w1', tab_id: 'w1:t1',
      agent_status: 'idle', cwd: i === 2 ? '/other' : cwd, terminal_title_stripped: title, state_change_seq: 1, revision: 1 };
  });
  const herdr = { request: async (method: string) => {
    if (method === 'agent.list') return { agents };
    if (method === 'workspace.list') return { workspaces: [{ workspace_id: 'w1', label: 'test', number: 1 }] };
    if (method === 'session.snapshot') return { snapshot: { protocol: 22 } };
    if (method === 'pane.read') return { read: { text: [...prompts, 'draft'].map((s) => '› ' + s).join('\n') } };
    throw new Error('unexpected request');
  } } as unknown as HerdrClient;
  const clock = { now: Date.now() };
  return { writer, clock, agents, service: new AgentService({ config, herdr, now: () => clock.now }) };
}

it('shares one snapshot across concurrency groups, validating each prefix, cwd, source, header and legacy screen', async () => {
  const { writer, clock, agents, service } = fixture();
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  const begins = () => exec.mock.calls.filter(([sql]) => sql === 'BEGIN').length;
  try {
    const list = await service.list();
    const rows = list.groups[0]!.agents;
    expect(begins()).toBe(1);
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM threads'))).toHaveLength(2);
    for (const [i, agent] of agents.entries()) {
      expect(rows.find((a) => a.paneId === agent.pane_id)?.chatMode, agent.pane_id)
        .toBe([1, 2, 3, 4].includes(i) ? 'terminal' : 'chat');
    }
    await service.list();
    expect(begins()).toBe(1);
    clock.now += 31_000;
    const live = await service.liveTranscripts();
    expect(begins()).toBe(2);
    expect(live.running.size).toBe(8);
    expect(live.unconfirmed).toHaveLength(4);
  } finally {
    prepare.mockRestore();
    exec.mockRestore();
    writer.close();
  }
});

it('waits for a busy database once and resolves all eligible panes on a later poll', async () => {
  const { writer, clock, service } = fixture();
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  try {
    writer.exec('BEGIN EXCLUSIVE');
    const busy = await service.list();
    expect(busy.groups[0]!.agents.every((a) => a.chatMode === 'terminal')).toBe(true);
    expect(exec.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1);
    writer.exec('ROLLBACK');
    clock.now += 1600;
    const restored = await service.list();
    expect(restored.groups[0]!.agents.filter((a) => a.chatMode === 'chat')).toHaveLength(8);
    expect(exec.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(2);
  } finally {
    exec.mockRestore();
    writer.close();
  }
});
