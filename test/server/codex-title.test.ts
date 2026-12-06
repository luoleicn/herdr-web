import { describe, expect, it } from 'vitest';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { checkCodexTitles } from '../../src/server/herdr/codex-title.js';
import { startFakeHerdr } from '../helpers/fakeHerdr.js';

const ID = '0190aaaa-bbbb-7ccc-8ddd-000100000001';
const pane = (pane_id: string, agent: string, title: string) =>
  ({ pane_id, workspace_id: 'w1', tab_id: 'w1:t1', agent, agent_status: 'idle', cwd: '/w/p', revision: 1, state_change_seq: 1, terminal_title_stripped: title });

describe('codex-title-status', () => {
  it('counts Codex panes whose title carries a thread ID and lists the others without printing IDs', async () => {
    const agents = [pane('w1:p1', 'codex', `Task | p | ${ID.slice(0, 29)}...`), pane('w1:p2', 'codex', 'Legacy | p'), pane('w1:p3', 'claude', 'Claude')];
    const fake = await startFakeHerdr({ 'agent.list': () => ({ agents }) });
    try {
      const client = new HerdrClient({ socketPath: fake.socketPath });
      const out: string[] = [];
      expect(await checkCodexTitles(client, (line) => out.push(line))).toBe(1);
      expect(out.join('')).toContain('1/2');
      expect(out.join('')).toContain('w1:p2');
      expect(out.join('')).not.toContain('w1:p1');
      expect(out.join('')).not.toContain(ID.slice(0, 8));
      agents.splice(1, 1);
      expect(await checkCodexTitles(client, () => {})).toBe(0);
    } finally {
      await fake.close();
    }
  });

  it('fails when there is no Codex pane to check', async () => {
    const fake = await startFakeHerdr({ 'agent.list': () => ({ agents: [] }) });
    try {
      const out: string[] = [];
      expect(await checkCodexTitles(new HerdrClient({ socketPath: fake.socketPath }), (line) => out.push(line))).toBe(1);
      expect(out.join('')).toContain('0/0');
    } finally {
      await fake.close();
    }
  });
});
