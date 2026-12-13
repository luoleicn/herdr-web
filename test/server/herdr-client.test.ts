import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HerdrClient, HerdrError, HerdrUnavailableError } from '../../src/server/herdr/client.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';

let fake: FakeHerdr | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

describe('HerdrClient', () => {
  it('unwraps result', async () => {
    fake = await startFakeHerdr({ 'agent.list': () => ({ type: 'agent_list', agents: [] }) });
    const c = new HerdrClient({ socketPath: fake.socketPath });
    await expect(c.request('agent.list', {})).resolves.toEqual({ type: 'agent_list', agents: [] });
    expect(fake.calls[0]).toEqual({ method: 'agent.list', params: {} });
  });

  it('maps error', async () => {
    fake = await startFakeHerdr({
      'pane.read': () => ({ error: { code: 'pane_not_found', message: 'x' } }),
    });
    const c = new HerdrClient({ socketPath: fake.socketPath });
    const err = await c.request('pane.read', { pane_id: 'w9:p9' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HerdrError);
    expect((err as HerdrError).code).toBe('pane_not_found');
  });

  it('unavailable when socket missing', async () => {
    const c = new HerdrClient({ socketPath: join(tmpdir(), 'no-such-herdr.sock') });
    await expect(c.request('agent.list', {})).rejects.toBeInstanceOf(HerdrUnavailableError);
  });

  it('timeout', async () => {
    fake = await startFakeHerdr({ 'agent.list': () => new Promise(() => {}) });
    const c = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 200 });
    await expect(c.request('agent.list', {})).rejects.toBeInstanceOf(HerdrUnavailableError);
  });

  it('response split across chunks', async () => {
    fake = await startFakeHerdr({ 'workspace.list': () => ({ type: 'workspace_list', workspaces: [] }) });
    fake.splitResponses = true;
    const c = new HerdrClient({ socketPath: fake.socketPath });
    await expect(c.request('workspace.list', {})).resolves.toEqual({ type: 'workspace_list', workspaces: [] });
  });

  it('rejects mismatched reply id or malformed error payload', async () => {
    const { createServer } = await import('node:net');
    const { mkdtempSync } = await import('node:fs');
    const path = join(mkdtempSync(join(tmpdir(), 'hw-bad-herdr-')), 'h.sock');
    let reply = '';
    const srv = createServer((sock) => {
      sock.once('data', () => sock.end(reply + '\n'));
    });
    await new Promise<void>((r) => srv.listen(path, r));
    try {
      const c = new HerdrClient({ socketPath: path });
      reply = JSON.stringify({ id: 'wrong-id', result: { ok: true } });
      await expect(c.request('agent.list', {})).rejects.toBeInstanceOf(HerdrUnavailableError);
      reply = JSON.stringify({ error: 'string-not-object' });
      await expect(c.request('agent.list', {})).rejects.toBeInstanceOf(HerdrUnavailableError);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
