import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import { buildApp } from '../../src/server/http/app.js';
import { liveRoutes } from '../../src/server/live/hub.js';
import { AgentService } from '../../src/server/agents/service.js';
import { SeenStore } from '../../src/server/agents/seen.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import type { ServerMsg } from '../../src/shared/types.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, staticDir } from '../helpers/auth.js';
import { prompt, reply, toolUse, toolResult } from '../helpers/claudeGen.js';

let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
  await fake?.close();
  app = null;
  fake = null;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const claudeScreen = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/claude-bash.txt'), 'utf8');

function agent(p: Partial<RawAgent> & { pane_id: string }): RawAgent {
  return { workspace_id: 'w1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'idle', cwd: '/repo/p', revision: 1, state_change_seq: 1, ...p };
}

async function setup(agents: RawAgent[], heartbeatMs = 30_000) {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-proj-'));
  mkdirSync(join(projects, '-repo-p'));
  const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
  writeFileSync(transcript, [prompt('你好'), reply('你好！')].join('\n') + '\n');
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const state = { agents, revision: 1 };
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
    'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
    'pane.read': (p: { source: string }) => ({
      type: 'pane_read',
      read: { text: p.source === 'visible' ? claudeScreen : 'screen', revision: state.revision, truncated: false },
    }),
    'pane.process_info': () => ({ process_info: { foreground_processes: [] } }),
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
  const auth = authDeps(config);
  const agentsSvc = new AgentService({ herdr, config, seen: new SeenStore(join(config.paths.dataDir, 'seen.json')) });
  app = await buildApp({
    config,
    staticDir: staticDir(),
    plugins: [
      liveRoutes({ agents: agentsSvc, herdr, config, sessions: auth.sessions, devices: auth.devices, intervals: { agentsMs: 40, watchMs: 30, heartbeatMs } }),
    ],
  });
  await app.ready();
  return { app, state, cookie: loginCookie(auth), transcript, auth };
}

async function connect(cookie: string, origin = 'https://example.com') {
  const ws = await app!.injectWS('/herdr/api/live', { headers: { host: 'example.com', origin, cookie } });
  sockets.push(ws);
  const msgs: ServerMsg[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMsg));
  return { ws, msgs, closed };
}

const of = <T extends ServerMsg['type']>(msgs: ServerMsg[], t: T) =>
  msgs.filter((m): m is Extract<ServerMsg, { type: T }> => m.type === t);

async function until(cond: () => boolean, ms = 1500) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

describe('live hub', () => {
  it('rejects bad origin', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    await expect(
      app!.injectWS('/herdr/api/live', { headers: { host: 'example.com', origin: 'https://evil.test', cookie } }),
    ).rejects.toThrow(/403/);
  });

  it('closes 4401 when session invalid', async () => {
    await setup([agent({ pane_id: 'w1:p1' })]);
    const { closed } = await connect('hw_session=' + 'x'.repeat(43));
    expect(await closed).toBe(4401);
  });

  it('sends agents on connect', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { msgs } = await connect(cookie);
    await until(() => msgs.length > 0);
    expect(msgs[0]).toMatchObject({ type: 'agents', snapshot: { herdr: 'ok' } });
  });

  it('broadcasts only on change', async () => {
    const { cookie, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { msgs } = await connect(cookie);
    await sleep(200);
    expect(of(msgs, 'agents')).toHaveLength(1);
    state.agents = [agent({ pane_id: 'w1:p1', agent_status: 'working', revision: 2 })];
    await until(() => of(msgs, 'agents').length === 2);
    expect(of(msgs, 'agents')[1]!.snapshot.groups[0]!.agents[0]!.status).toBe('working');
  });

  it('pong', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'ping' }));
    await until(() => of(msgs, 'pong').length === 1);
  });

  it('stops polling with no clients', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connect(cookie);
    await until(() => msgs.length > 0);
    ws.terminate();
    await sleep(150);
    const n = fake!.calls.length;
    await sleep(300);
    expect(fake!.calls.length).toBe(n);
  });

  it('terminates silent clients', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })], 60);
    const { msgs, closed } = await connect(cookie);
    await until(() => msgs.length > 0);
    await closed;
    await sleep(100);
    const n = fake!.calls.length;
    await sleep(200);
    expect(fake!.calls.length).toBe(n);
  });

  it('keeps clients that keep talking', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })], 60);
    const { ws, msgs } = await connect(cookie);
    const pinger = setInterval(() => ws.send(JSON.stringify({ type: 'ping' })), 20);
    await sleep(400);
    clearInterval(pinger);
    expect(ws.readyState).toBe(ws.OPEN);
    expect(msgs.length).toBeGreaterThan(0);
  });

  it('chat upsert', async () => {
    const { cookie, transcript } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
    ]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await sleep(100);
    appendFileSync(transcript, prompt('清理') + '\n' + toolUse('lt1', 'rm -rf dist') + '\n');
    await until(() => of(msgs, 'chat_upsert').some((m) => m.items.some((i) => i.id === 'lt1')));
    const first = of(msgs, 'chat_upsert').at(-1)!;
    expect(first.paneId).toBe('w1:p1');
    expect(first.items.find((i) => i.id === 'lt1')).toMatchObject({ status: 'pending' });
    appendFileSync(transcript, toolResult('lt1', 'ok') + '\n');
    await until(() => of(msgs, 'chat_upsert').some((m) => m.items.some((i) => i.id === 'lt1' && i.kind === 'tool' && i.status === 'ok')));
  });

  it('screen only when terminal', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await sleep(200);
    expect(fake!.calls.filter((c) => c.method === 'pane.read' && c.params.source === 'recent_unwrapped')).toHaveLength(0);
    expect(of(msgs, 'screen')).toHaveLength(0);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    await until(() => of(msgs, 'screen').length === 1);
    expect(of(msgs, 'screen')[0]!.snapshot).toMatchObject({ paneId: 'w1:p1', text: 'screen', revision: 1, dialog: null });
  });

  it('blocked pushes dialog', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    const { ws, msgs } = await connect(cookie);
    await until(() => msgs.length > 0);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await until(() => of(msgs, 'screen').length >= 1);
    expect(of(msgs, 'screen')[0]!.snapshot.dialog?.options).toHaveLength(3);
  });

  it('never focuses', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    await until(() => of(msgs, 'screen').length >= 1);
    expect(fake!.calls.some((c) => c.method.endsWith('.focus'))).toBe(false);
  });

  it('closes 4401 when the device is revoked mid-session', async () => {
    const { cookie, auth } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { msgs, closed } = await connect(cookie);
    await until(() => msgs.length > 0);
    auth.devices.remove('我的手机');
    expect(await closed).toBe(4401);
  });

  it('pushes the latest turn as soon as a pane is watched', async () => {
    const { cookie } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
    ]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await until(() => of(msgs, 'chat_upsert').length === 1);
    expect(of(msgs, 'chat_upsert')[0]!.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
  });

  it('sends only new or changed items', async () => {
    const { cookie, transcript } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
    ]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await until(() => of(msgs, 'chat_upsert').length === 1);
    appendFileSync(transcript, toolUse('d1', 'ls') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 2);
    expect(of(msgs, 'chat_upsert')[1]!.items.map((i) => i.id)).toEqual(['d1']);
    appendFileSync(transcript, toolResult('d1', 'a b') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 3);
    expect(of(msgs, 'chat_upsert')[2]!.items).toEqual([expect.objectContaining({ id: 'd1', status: 'ok' })]);
  });

  it('survives malformed client messages', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connect(cookie);
    for (const bad of ['null', '[]', '42', '{"type":"watch","paneId":5}', '{"type":"watch"}', 'not json']) ws.send(bad);
    await sleep(100);
    ws.send(JSON.stringify({ type: 'ping' }));
    await until(() => of(msgs, 'pong').length === 1);
  });
});
