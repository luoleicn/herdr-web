import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import { buildApp } from '../../src/server/http/app.js';
import { liveRoutes } from '../../src/server/live/hub.js';
import { AgentService } from '../../src/server/agents/service.js';
import { SeenStore } from '../../src/server/agents/seen.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { FORMATS, readPage } from '../../src/server/transcripts/paging.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import type { ServerMsg } from '../../src/shared/types.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, staticDir } from '../helpers/auth.js';
import { prompt, reply, toolUse, toolResult, turns } from '../helpers/claudeGen.js';
import { agyLog, agyReply } from '../helpers/agyGen.js';
import { createErrorLog, type ErrorLog } from '../../src/server/errlog.js';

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

function claudeAgent(status: RawAgent['agent_status'] = 'idle'): RawAgent {
  return agent({ pane_id: 'w1:p1', agent_status: status, agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } });
}

async function setup(agents: RawAgent[], heartbeatMs = 30_000, errorLog?: ErrorLog) {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-proj-'));
  mkdirSync(join(projects, '-repo-p'));
  const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
  writeFileSync(transcript, [prompt('你好'), reply('你好！')].join('\n') + '\n');
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const state = { agents, revision: 1, visible: claudeScreen };
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
    'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
    'pane.read': (p: { source: string }) => ({
      type: 'pane_read',
      read: { text: p.source === 'visible' ? state.visible : 'screen', revision: state.revision, truncated: false },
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
      liveRoutes({ agents: agentsSvc, herdr, config, sessions: auth.sessions, devices: auth.devices, intervals: { agentsMs: 40, watchMs: 30, heartbeatMs }, errorLog }),
    ],
  });
  await app.ready();
  return { app, state, cookie: loginCookie(auth), transcript, auth, config, agentsSvc };
}

async function connect(cookie: string, origin = 'https://example.com', delta = false) {
  const msgs: ServerMsg[] = [];
  // 缓存快照可能在握手完成的同一刻到达。
  const ws = await app!.injectWS('/herdr/api/live' + (delta ? '?delta=1' : ''), { headers: { host: 'example.com', origin, cookie } }, {
    onInit: (socket) => { socket.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMsg)); },
  });
  sockets.push(ws);
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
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

  it('negotiates deltas per client and always starts a new connection with the current snapshot', async () => {
    const { state, cookie } = await setup([agent({ pane_id: 'w1:p1' }), agent({ pane_id: 'w1:p2' })]);
    const modern = await connect(cookie, undefined, true);
    const legacy = await connect(cookie);
    await until(() => modern.msgs.length > 0 && legacy.msgs.length > 0);
    expect(modern.msgs[0]?.type).toBe('agents');
    state.agents[1] = agent({ pane_id: 'w1:p2', terminal_title_stripped: 'new' });
    await until(() => modern.msgs.length >= 2 && legacy.msgs.length >= 2);
    expect(modern.msgs[1]).toMatchObject({ type: 'agents_delta', changed: [{ paneId: 'w1:p2', title: 'new' }] });
    expect(modern.msgs[1]).not.toHaveProperty('layout');
    expect(legacy.msgs[1]!.type).toBe('agents');
    const next = await connect(cookie, undefined, true);
    await until(() => next.msgs.length > 0);
    expect(next.msgs[0]).toEqual(legacy.msgs[1]);
  });

  it('logs an unexpected failure while polling and keeps going', async () => {
    const lines: string[] = [];
    const { cookie, agentsSvc } = await setup([agent({ pane_id: 'w1:p1' })], 30_000, createErrorLog({ write: (l) => lines.push(l) }));
    const list = agentsSvc.list.bind(agentsSvc);
    let fail = true;
    agentsSvc.list = async () => {
      if (fail) throw new TypeError('/home/someone/private');
      return list();
    };
    const { msgs } = await connect(cookie);
    await until(() => lines.length > 0);
    expect(lines[0]).toMatch(/^herdr-web: live agents failed: TypeError/);
    fail = false;
    await until(() => msgs.length > 0);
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

  it('streams menu changes with the same Herdr revision alongside ordinary terminal watches', async () => {
    const { cookie, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    state.visible = 'Select Model\n› Model A\n  Model B';
    const terminal = await connect(cookie);
    const command = await connect(cookie);
    terminal.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    command.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true, viewport: true }));
    await until(() => of(terminal.msgs, 'screen').length === 1 && of(command.msgs, 'screen').length === 1);
    expect(of(terminal.msgs, 'screen')[0]!.snapshot.text).toBe('screen');
    expect(of(command.msgs, 'screen')[0]!.snapshot).toMatchObject({ text: state.visible, viewport: true });

    state.visible = 'Select Reasoning Level for Model A\n› 1. Medium';
    await until(() => of(command.msgs, 'screen').length === 2);
    expect(of(command.msgs, 'screen')[1]!.snapshot).toMatchObject({ text: state.visible, revision: state.revision });

    state.visible = '› Ask Codex to do anything';
    await until(() => of(command.msgs, 'screen').length === 3);
    expect(of(command.msgs, 'screen')[2]!.snapshot).toMatchObject({ text: state.visible, revision: state.revision });
    await sleep(100);
    expect(of(command.msgs, 'screen')).toHaveLength(3);
    expect(of(terminal.msgs, 'screen')).toHaveLength(1);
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

  it('resumes a fresh connection from the received byte position', async () => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    const first = await connect(cookie);
    first.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: 0 }));
    await until(() => of(first.msgs, 'chat_upsert').length === 1);
    const initial = await readPage(transcript, FORMATS.claude, {});
    expect(initial.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
    expect(initial.end).toBe(statSync(transcript).size);
    first.ws.terminate();
    appendFileSync(transcript, reply('断线期间新增') + '\n');
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: initial.end, transcriptId: initial.transcriptId }));
    await until(() => of(msgs, 'chat_upsert').length === 1);
    expect(of(msgs, 'chat_upsert')[0]!.items).toEqual([expect.objectContaining({ markdown: '断线期间新增' })]);
  });

  it('waits for a valid client position', async () => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    const { ws, msgs } = await connect(cookie);
    for (const after of [undefined, null, -1, 0.5, '0']) {
      ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after }));
    }
    appendFileSync(transcript, reply('新') + '\n');
    await sleep(150);
    expect(of(msgs, 'chat_upsert')).toHaveLength(0);
    expect(of(msgs, 'chat_reset')).toHaveLength(0);
  });

  it('sends only new or changed items', async () => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    const page = await readPage(transcript, FORMATS.claude, {});
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: page.end, transcriptId: page.transcriptId }));
    appendFileSync(transcript, toolUse('d1', 'ls') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 1);
    expect(of(msgs, 'chat_upsert')[0]!.items).toEqual([expect.objectContaining({ id: 'd1', status: 'pending' })]);
    appendFileSync(transcript, toolResult('d1', 'a b') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 2);
    expect(of(msgs, 'chat_upsert')[1]).toMatchObject({ end: statSync(transcript).size, items: [{ id: 'd1', status: 'ok' }] });
  });

  it.each(['too far behind', 'past the end'])('resets an incompatible cursor (%s)', async (reason) => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    const page = await readPage(transcript, FORMATS.claude, {});
    if (reason === 'too far behind') appendFileSync(transcript, turns(300, 'y'.repeat(4000)));
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: reason === 'too far behind' ? 0 : page.end + 1, transcriptId: page.transcriptId }));
    await until(() => of(msgs, 'chat_reset').length === 1);
    expect(of(msgs, 'chat_upsert')).toHaveLength(0);
  });

  it.each([false, true])('resets after a session change in the same pane (reconnected: %s)', async (reconnect) => {
    const { cookie, transcript, state } = await setup([claudeAgent()]);
    const old = await readPage(transcript, FORMATS.claude, {});
    const first = await connect(cookie);
    first.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: 0, transcriptId: old.transcriptId }));
    await until(() => of(first.msgs, 'chat_upsert').length === 1);
    if (reconnect) first.ws.terminate();
    const replacement = join(dirname(transcript), 'sess-2.jsonl');
    writeFileSync(replacement, turns(10));
    state.agents = [agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-2' } })];
    const client = reconnect ? await connect(cookie) : first;
    if (reconnect) client.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: old.end, transcriptId: old.transcriptId }));
    await until(() => of(client.msgs, 'chat_reset').length === 1);
    expect(of(client.msgs, 'chat_upsert')).toHaveLength(reconnect ? 0 : 1);
  });

  it('resets once when a watched transcript is replaced', async () => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: 0 }));
    await until(() => of(msgs, 'chat_upsert').length === 1);
    writeFileSync(`${transcript}.new`, turns(12));
    renameSync(`${transcript}.new`, transcript);
    await until(() => of(msgs, 'chat_reset').length === 1);
    await sleep(100);
    expect(of(msgs, 'chat_reset')).toHaveLength(1);
    expect(of(msgs, 'chat_upsert')).toHaveLength(1);
  });

  it('pushes appended AGY messages and resets when the pane reports a new conversation', async () => {
    const first = '11111111-0000-4000-8000-000000000001';
    const second = '22222222-0000-4000-8000-000000000002';
    const agy = (value: string) => agent({ pane_id: 'w1:p1', agent: 'agy', agent_session: { agent: 'agy', kind: 'id', value } });
    const { cookie, config, state } = await setup([agy(first)]);
    const transcript = agyLog(config.paths.agyBrain, first, agyReply(0, '合成的初始回复'));
    const page = await readPage(transcript, FORMATS.agy, {});
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: page.end, transcriptId: page.transcriptId }));
    appendFileSync(transcript, agyReply(1, '合成的增量回复\n![合成截图](./fixture.png)') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 1);
    expect(of(msgs, 'chat_upsert')[0]!.items).toMatchObject([{ kind: 'assistant', images: [{ label: '合成截图' }] }]);

    agyLog(config.paths.agyBrain, second, agyReply(0, '新的合成会话'));
    state.agents = [agy(second)];
    await until(() => of(msgs, 'chat_reset').length === 1);
  });

  it('pushes activity changes and clears them once when work stops', async () => {
    const { cookie, state } = await setup([claudeAgent('working')]);
    state.visible = '✽ Cogitating… (1m 12s · ↓ 1.2k tokens)\n❯ ';
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await until(() => of(msgs, 'activity').length === 1);
    expect(of(msgs, 'activity')[0]).toMatchObject({ paneId: 'w1:p1', activity: { elapsedSec: 72, tokens: '1.2k' } });
    await sleep(100);
    expect(of(msgs, 'activity')).toHaveLength(1);
    state.visible = '✽ Cogitating… (1m 13s · ↓ 1.2k tokens)';
    await until(() => of(msgs, 'activity').length === 2);
    expect(of(msgs, 'activity')[1]!.activity?.elapsedSec).toBe(73);
    state.agents = [claudeAgent('done')];
    await until(() => of(msgs, 'activity').length === 3);
    expect(of(msgs, 'activity')[2]!.activity).toBeNull();
    await sleep(100);
    expect(of(msgs, 'activity')).toHaveLength(3);
  });

  it('does not read activity in terminal view', async () => {
    const { cookie } = await setup([claudeAgent('working')]);
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    await until(() => of(msgs, 'screen').length === 1);
    expect(of(msgs, 'activity')).toHaveLength(0);
    expect(fake!.calls.some((c) => c.method === 'pane.read' && c.params.source === 'visible')).toBe(false);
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
