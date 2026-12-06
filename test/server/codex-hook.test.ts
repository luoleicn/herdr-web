import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { checkCodexHook } from '../../src/server/herdr/codex-hook.js';
import { startFakeHerdr } from '../helpers/fakeHerdr.js';

describe('Codex SessionStart integration', () => {
  it('verifies that one pane switches to a new native reference and restores the original', async () => {
    const refs = new Map([['fixture-pane-a', 'fixture-first'], ['fixture-pane-b', 'fixture-second']]);
    const fake = await startFakeHerdr({
      'agent.list': () => ({ agents: [...refs].map(([pane_id, value]) => ({
        pane_id, workspace_id: 'fixture', cwd: '/synthetic', agent: 'codex',
        agent_session: { agent: 'codex', kind: 'id', value },
      })) }),
    });
    try {
      const messages: string[] = [];
      const client = new HerdrClient({ socketPath: fake.socketPath });
      let step = 0;
      expect(await checkCodexHook(client, msg => messages.push(msg), async () => {
        refs.set('fixture-pane-a', ++step === 1 ? 'fixture-new' : 'fixture-first');
      })).toBe(0);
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
