import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { connect as connectTcp } from 'node:net';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../../src/server/http/app.js';
import { apiRoutes } from '../../src/server/http/api-routes.js';
import { liveRoutes } from '../../src/server/live/hub.js';
import { PendingInputTracker } from '../../src/server/pending/tracker.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { FORMATS, readPage } from '../../src/server/transcripts/paging.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import type { ServerMsg } from '../../src/shared/types.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, ORIGIN, staticDir } from '../helpers/auth.js';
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
  const state = { agents, revision: 1, visible: claudeScreen, terminal: 'screen', processes: [] as Array<{ pid: number; name: string; argv: string[] }> };
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
    'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
    'pane.read': (p: { source: string }) => ({
      type: 'pane_read',
      read: { text: p.source === 'visible' ? state.visible : state.terminal, revision: state.revision, truncated: false },
    }),
    'pane.process_info': () => ({ process_info: { foreground_processes: state.processes } }),
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
  const auth = authDeps(config);
  const agentsSvc = new AgentService({ herdr, config });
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

async function connect(cookie: string, origin = 'https://example.com') {
  const msgs: ServerMsg[] = [];
  // 缓存快照可能在握手完成的同一刻到达。
  const ws = await app!.injectWS('/herdr/api/live', { headers: { host: 'example.com', origin, cookie } }, {
    onInit: (socket) => { socket.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMsg)); },
  });
  sockets.push(ws);
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  return { ws, msgs, closed };
}

/** 走真实端口连接：injectWS 不协商压缩。received() 是这条连接至今从网络收到的字节数。 */
async function connectOverNetwork(cookie: string, perMessageDeflate: boolean) {
  await app!.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app!.server.address() as { port: number };
  const msgs: ServerMsg[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/herdr/api/live`, {
    perMessageDeflate, headers: { host: 'example.com', origin: 'https://example.com', cookie },
  });
  sockets.push(ws);
  let received = () => 0;
  ws.on('upgrade', (res) => { received = () => res.socket.bytesRead; });
  ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMsg));
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  await new Promise<void>((done, fail) => { ws.on('open', done); ws.on('error', fail); });
  return { ws, msgs, closed, received: () => received() };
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

  it('reads nothing from an unauthenticated connection and drops it when the client never answers', async () => {
    await setup([agent({ pane_id: 'w1:p1' })]);
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const parsed: string[] = [];
    app!.websocketServer.on('connection', (s) => {
      s.on('error', (e) => parsed.push(e.message));
      s.on('message', () => parsed.push('message'));
    });
    const { port } = app!.server.address() as { port: number };
    const started = Date.now();
    const tcp = connectTcp(port, '127.0.0.1');
    // 保留位非法的帧：只要还在解析就会报错。一份紧跟握手，一份在收到关闭码之后。
    const invalidFrame = Buffer.from([0xf1, 0x80, 0, 0, 0, 0]);
    tcp.write(Buffer.concat([Buffer.from([
      'GET /herdr/api/live HTTP/1.1', 'Host: example.com', 'Origin: https://example.com', 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Extensions: permessage-deflate', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
    ].join('\r\n')), invalidFrame]));
    let received = Buffer.alloc(0);
    let answered = false;
    tcp.on('data', (b) => {
      received = Buffer.concat([received, b]);
      if (answered || !received.includes('unauthorized')) return;
      answered = true;
      tcp.write(invalidFrame);
    });
    tcp.on('error', () => {});
    await new Promise((r) => tcp.on('close', r));
    const frame = received.subarray(received.indexOf('\r\n\r\n') + 4);
    expect(frame[0]).toBe(0x88);
    expect(frame.readUInt16BE(2)).toBe(4401);
    expect(parsed).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('sends agents on connect', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { msgs } = await connect(cookie);
    await until(() => msgs.length > 0);
    expect(msgs[0]).toMatchObject({ type: 'agents', snapshot: { herdr: 'ok' } });
  });

  it('compresses live messages against earlier ones, so a repeated terminal screen costs little', async () => {
    const { state, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'working' })]);
    const lines = Array.from({ length: 300 }, (_, i) => createHash('sha256').update(String(i)).digest('hex'));
    const show = (seconds: number) => { state.terminal = [...lines, `Working (${seconds}s)`].join('\n'); state.revision++; };
    show(1);
    const { ws, msgs, received } = await connectOverNetwork(cookie, true);
    expect(ws.extensions).toContain('permessage-deflate');
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    await until(() => of(msgs, 'screen').length === 1);
    const first = received();
    show(2);
    await until(() => of(msgs, 'screen').length === 2);
    expect(of(msgs, 'screen')[1]!.snapshot.text).toBe(state.terminal);
    expect(state.terminal.length).toBeGreaterThan(19_000);
    expect(received() - first).toBeLessThan(1000);
  });

  it('sends plain messages to a client without compression support', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connectOverNetwork(cookie, false);
    expect(ws.extensions).toBe('');
    await until(() => msgs.length > 0);
    expect(msgs[0]).toMatchObject({ type: 'agents', snapshot: { herdr: 'ok' } });
  });

  it('applies the message size limit after decompression', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, closed, msgs } = await connectOverNetwork(cookie, true);
    await until(() => msgs.length > 0);
    ws.send('x'.repeat(200_000));
    expect(await closed).toBe(1009);
  });

  it('sends only changed cards after the first snapshot and starts a new connection with the current one', async () => {
    const { state, cookie } = await setup([agent({ pane_id: 'w1:p1' }), agent({ pane_id: 'w1:p2' })]);
    const { msgs } = await connect(cookie);
    await until(() => msgs.length > 0);
    expect(msgs[0]?.type).toBe('agents');
    state.agents[1] = agent({ pane_id: 'w1:p2', terminal_title_stripped: 'new' });
    await until(() => msgs.length >= 2);
    expect(msgs[1]).toMatchObject({ type: 'agents_delta', changed: [{ paneId: 'w1:p2', title: 'new' }] });
    expect(msgs[1]).not.toHaveProperty('layout');
    const next = await connect(cookie);
    await until(() => next.msgs.length > 0);
    expect(of(next.msgs, 'agents')[0]!.snapshot.groups[0]!.agents.map((a) => a.title)).toContain('new');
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

  it('streams Codex async questions without blocking, suppressing spinner redraws and clearing resolved prompts', async () => {
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', agent_status: 'working' });
    const { state, cookie } = await setup([pane]);
    state.visible = '• Working (3s)\n• Queued follow-up inputs\n? 1 question\nshift+← to answer\n› Ask Codex to do anything';
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: pane.pane_id, terminal: false }));
    await until(() => of(msgs, 'screen').length === 1);
    expect(of(msgs, 'screen')[0]!.snapshot).toMatchObject({ question: { current: 0, total: 1 }, text: '', dialog: null });
    state.visible = state.visible.replace('3s', '4s');
    await sleep(120);
    expect(of(msgs, 'screen')).toHaveLength(1);
    state.visible = '• Queued follow-up inputs\n\nExample question\n\nType your answer\n\nenter submit   ^] skip   shift+→ main prompt';
    await until(() => of(msgs, 'screen').length === 2);
    expect(of(msgs, 'screen')[1]!.snapshot.question?.title).toBe('Example question');
    pane.agent_status = 'idle';
    state.visible = '› Ask Codex to do anything';
    await until(() => of(msgs, 'screen').length === 3);
    expect(of(msgs, 'screen')[2]!.snapshot.question).toBeUndefined();
    await sleep(100);
    const calls = () => fake!.calls.filter((c) => c.method === 'pane.read' && c.params.source === 'visible').length;
    const idle = calls();
    await sleep(120);
    expect(calls()).toBe(idle);
  });

  it('recovers an async question when the manual viewport first saw a partial redraw', async () => {
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', agent_status: 'blocked' });
    const { state, cookie } = await setup([pane]);
    state.visible = 'Working · Main │ Ready\n← for agents · ? for shortcuts · ^/ for side │';
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: pane.pane_id, terminal: true, viewport: true }));
    await until(() => of(msgs, 'screen').length === 1);
    expect(of(msgs, 'screen')[0]!.snapshot.frameId).toBeTruthy();
    state.visible = '• Queued follow-up inputs │\n? 1 question │\nshift+← to answer │\n› Ask Codex to do anything │›\n' + state.visible;
    await until(() => of(msgs, 'screen').length === 2);
    const snap = of(msgs, 'screen')[1]!.snapshot;
    expect(snap).toMatchObject({ viewport: true, question: { current: 0, total: 1 }, dialog: null });
    expect(snap.frameId).toBeUndefined();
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

  it('streams only changed approval cards in chat, and full ANSI on switching to terminal', async () => {
    const { cookie, state } = await setup([claudeAgent('blocked')]);
    const { ws, msgs } = await connect(cookie);
    const watch = (terminal: boolean) => ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal }));
    watch(false);
    await until(() => of(msgs, 'screen').length === 1);
    const card = of(msgs, 'screen')[0]!.snapshot;
    expect(card).toMatchObject({ dialogOnly: true, text: '', dialog: { id: expect.any(String) } });
    state.revision++;
    await sleep(100);
    expect(of(msgs, 'screen')).toHaveLength(1);
    expect(fake!.calls.some((c) => c.method === 'pane.read' && c.params.format === 'ansi')).toBe(false);
    state.visible = 'Choose?\n1. Alpha\n2. Beta';
    await until(() => of(msgs, 'screen').length === 2);
    expect(of(msgs, 'screen')[1]!.snapshot.dialog?.title).toBe('Choose?');
    const other = await connect(cookie);
    other.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    await until(() => of(other.msgs, 'screen').length === 1);
    expect(of(other.msgs, 'screen')[0]!.snapshot.text).toBe('screen');
    expect(of(msgs, 'screen')).toHaveLength(2);
    watch(true);
    await until(() => of(msgs, 'screen').length === 3);
    expect(of(msgs, 'screen')[2]!.snapshot.text).toBe('screen');
  });

  it('sends a long tool result as a detail token', async () => {
    const { cookie, transcript } = await setup([claudeAgent()]);
    appendFileSync(transcript, toolUse('long', 'npm test') + '\n');
    const page = await readPage(transcript, FORMATS.claude, {});
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: page.end, transcriptId: page.transcriptId }));
    appendFileSync(transcript, toolResult('long', 'result'.repeat(1000)) + '\n');
    await until(() => of(msgs, 'chat_upsert').length > 0);
    expect(of(msgs, 'chat_upsert')[0]!.items[0]).toMatchObject({ id: 'long', output: null, detailToken: expect.any(String) });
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

  /** 手机声明自己正显示什么，返回收到的重新加载通知。 */
  async function showing(cookie: string, page: { reason: string | null; verified: boolean }) {
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: page.reason !== null, page }));
    return () => of(msgs, 'chat_reset').length;
  }

  it('tells a page without a conversation to reload once the first message is written', async () => {
    const { cookie, transcript, state } = await setup([]);
    state.agents = [agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: '33333333-0000-4000-8000-000000000003' } })];
    const resets = await showing(cookie, { reason: 'noConversation', verified: true });
    await sleep(150);
    expect(resets()).toBe(0);
    writeFileSync(join(dirname(transcript), '33333333-0000-4000-8000-000000000003.jsonl'), prompt('第一条') + '\n');
    await until(() => resets() === 1, 4000);
    await sleep(150);
    expect(resets()).toBe(1);
  });

  it('tells a page to reload when the reason it shows is out of date', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const resets = await showing(cookie, { reason: 'noConversation', verified: false });
    await until(() => resets() === 1);
  });

  it('tells an unverified page to reload when the agent can be verified', async () => {
    const { cookie, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    const resets = await showing(cookie, { reason: 'claudeMissing', verified: false });
    await sleep(150);
    expect(resets()).toBe(0);
    state.processes = [{ pid: process.pid, name: 'claude', argv: [] }];
    await until(() => resets() === 1);
  });

  it('does not reload a verified page because one process lookup came back empty', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const resets = await showing(cookie, { reason: 'claudeMissing', verified: true });
    await sleep(200);
    expect(resets()).toBe(0);
  });

  it('tells an approval page to reload when Codex starts and stops needing an answer', async () => {
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex' });
    const { cookie, agentsSvc } = await setup([raw]);
    let agentId: string | null = null;
    agentsSvc.resolve = async () => ({ raw, transcript: { format: null, reason: 'codexReview' }, agentId });
    const waiting = await showing(cookie, { reason: 'codexReview', verified: false });
    await sleep(120);
    expect(waiting()).toBe(0);
    agentId = 'review';
    await until(() => waiting() === 1);
    const answering = await showing(cookie, { reason: 'codexReview', verified: true });
    await sleep(120);
    expect(answering()).toBe(0);
    agentId = null;
    await until(() => answering() === 1);
  });

  it('ignores a malformed page description', async () => {
    const { cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const { ws, msgs } = await connect(cookie);
    for (const page of ['x', { reason: 1, verified: false }, { reason: 'noConversation' }, { reason: 'made-up', verified: true }]) {
      ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true, page }));
      await sleep(60);
    }
    expect(of(msgs, 'chat_reset')).toHaveLength(0);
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

  it('does not push unreadable image paths from AGY tool output as images', async () => {
    const id = '11111111-0000-4000-8000-000000000003';
    const { cookie, config } = await setup([agent({ pane_id: 'w1:p1', agent: 'agy', agent_session: { agent: 'agy', kind: 'id', value: id } })]);
    const transcript = agyLog(config.paths.agyBrain, id, agyReply(0, '合成的初始回复'));
    const page = await readPage(transcript, FORMATS.agy, {});
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: page.end, transcriptId: page.transcriptId }));
    appendFileSync(transcript, [
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'cat README.md' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: new Date().toISOString(), content: '![说明图](./missing.png)' }),
    ].join('\n') + '\n');
    await until(() => of(msgs, 'chat_upsert').some((m) => m.items.some((item) => item.kind === 'tool')));
    const tools = of(msgs, 'chat_upsert').flatMap((m) => m.items).filter((item) => item.kind === 'tool');
    expect(tools.at(-1)).toMatchObject({ status: 'ok', output: '![说明图](./missing.png)' });
    expect(tools.some((item) => 'images' in item)).toBe(false);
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

  it('pushes the Claude suggestion while it is idle and clears it when work starts', async () => {
    const { cookie, state } = await setup([claudeAgent('working')]);
    const box = (input: string) => `● 好了\n${'─'.repeat(40)}\n❯ ${input}\n${'─'.repeat(40)}\n  ? for shortcuts`;
    state.visible = box('\x1b[2m运行一下测试\x1b[0m');
    const { ws, msgs } = await connect(cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false }));
    await until(() => of(msgs, 'activity').length === 1);
    expect(of(msgs, 'suggestion')).toHaveLength(0);
    state.agents = [claudeAgent('done')];
    await until(() => of(msgs, 'suggestion').length === 1);
    expect(of(msgs, 'suggestion')[0]).toMatchObject({ paneId: 'w1:p1', text: '运行一下测试' });
    await sleep(100);
    expect(of(msgs, 'suggestion')).toHaveLength(1);
    state.agents = [claudeAgent('working')];
    await until(() => of(msgs, 'suggestion').length === 2);
    expect(of(msgs, 'suggestion')[1]!.text).toBeNull();
  });

  it('does not look for suggestions in terminal view or for other agents', async () => {
    const { cookie } = await setup([claudeAgent('idle'), agent({ pane_id: 'w1:p2', agent: 'codex' })]);
    const a = await connect(cookie);
    a.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true }));
    const b = await connect(cookie);
    b.ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p2', terminal: false }));
    await until(() => of(a.msgs, 'screen').length === 1);
    await sleep(100);
    expect(fake!.calls.some((c) => c.method === 'pane.read' && c.params.source === 'visible' && c.params.format === 'ansi')).toBe(false);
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

  it('streams Claude queue-operation updates and sends mid-turn chat_upsert before clearing pending_inputs', async () => {
    const config = testConfig();
    const projects = mkdtempSync(join(tmpdir(), 'hw-proj-q-'));
    mkdirSync(join(projects, '-repo-p'));
    const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
    writeFileSync(transcript, [prompt('开始任务'), toolUse('t1', 'npm test')].join('\n') + '\n');
    config.paths.claudeProjects = projects;
    config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-q-'));

    const state = { agents: [claudeAgent('working')], visible: '✽ Running… (5s)' };
    fake = await startFakeHerdr({
      'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
      'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
      'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
      'pane.read': () => ({ type: 'pane_read', read: { text: state.visible, revision: 1, truncated: false } }),
      'pane.process_info': () => ({ process_info: { foreground_process_group_id: 4200, foreground_processes: [] } }),
      'agent.prompt': () => ({ type: 'agent_prompt' }),
    });
    const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
    const auth = authDeps(config);
    const agentsSvc = new AgentService({ herdr, config, procStart: async () => 1234 });
    const pending = new PendingInputTracker();
    const uploads = new UploadStore({ root: config.paths.uploadDir });
    app = await buildApp({
      config,
      staticDir: staticDir(),
      plugins: [
        apiRoutes({ agents: agentsSvc, pending, uploads, herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices }),
        liveRoutes({ agents: agentsSvc, pending, herdr, config, sessions: auth.sessions, devices: auth.devices, intervals: { agentsMs: 40, watchMs: 30 } }),
      ],
    });
    await app.ready();
    const cookie = loginCookie(auth);
    const page = await readPage(transcript, FORMATS.claude, {});
    const { ws, msgs } = await connect(cookie);
    await until(() => of(msgs, 'agents').length >= 1);
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: false, after: page.end, transcriptId: page.transcriptId }));
    await sleep(60);

    // 仅追加 queue-operation（无新气泡）：应立即推 pending_inputs，而不推空 chat_upsert
    appendFileSync(transcript, JSON.stringify({
      type: 'queue-operation', operation: 'enqueue', timestamp: '2026-01-01T00:00:01.000Z',
      sessionId: 'sess-1', content: '顺便加个回归测试',
    }) + '\n');
    await until(() => of(msgs, 'pending_inputs').some((m) => m.pending?.items.length === 1));
    expect(of(msgs, 'chat_upsert')).toHaveLength(0);
    expect(of(msgs, 'pending_inputs').at(-1)?.pending?.items[0]).toMatchObject({
      text: '顺便加个回归测试', state: 'observed', mode: 'unknown',
    });

    // mid-turn 吸收（remove + queued_command）：先收 chat_upsert(midTurn: true)，再收 pending_inputs: null
    appendFileSync(transcript, [
      JSON.stringify({ type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', sessionId: 'sess-1', content: '顺便加个回归测试' }),
      JSON.stringify({
        type: 'attachment', isSidechain: false, uuid: 'mid-1', timestamp: '2026-01-01T00:00:02.000Z',
        attachment: { type: 'queued_command', prompt: '顺便加个回归测试', commandMode: 'prompt', origin: { kind: 'human' } },
      }),
    ].join('\n') + '\n');
    await until(() => of(msgs, 'chat_upsert').length === 1 && of(msgs, 'pending_inputs').at(-1)?.pending === null);
    const upsertIdx = msgs.findIndex((m) => m.type === 'chat_upsert');
    const clearIdx = msgs.findLastIndex((m) => m.type === 'pending_inputs' && m.pending === null);
    expect(upsertIdx).toBeGreaterThan(-1);
    expect(clearIdx).toBeGreaterThan(upsertIdx);
    expect(of(msgs, 'chat_upsert')[0]!.items[0]).toMatchObject({ kind: 'user', text: '顺便加个回归测试', midTurn: true });
  });

  it('pushes submitted pending_inputs immediately on POST /prompt while working, shares Codex/AGY visible reads, and ignores unsupported kinds', async () => {
    const config = testConfig();
    config.paths.claudeProjects = mkdtempSync(join(tmpdir(), 'hw-proj-c-'));
    config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-c-'));

    const codexPane = agent({ pane_id: 'w1:p2', agent: 'codex', agent_status: 'working', terminal_id: 't-codex' });
    const agyPane = agent({ pane_id: 'w1:p3', agent: 'agy', agent_status: 'working', terminal_id: 't-agy', agent_session: { agent: 'agy', kind: 'id', value: '11111111-0000-4000-8000-000000000009' } });
    const otherPane = agent({ pane_id: 'w1:p4', agent: 'grok', agent_status: 'working', terminal_id: 't-grok' });
    const rule = '─'.repeat(60);
    const state = {
      agents: [codexPane, agyPane, otherPane],
      visibleByPane: {
        'w1:p2': [
          '• Working (9s • esc to interrupt)',
          '',
          '  • Messages to be submitted after next tool call',
          '    ↳ 检查边界条件',
          '',
          '› Ask Codex to do anything',
        ].join('\n'),
        'w1:p3': [
          '⢿  Running command... 2s',
          '▸ agy queued prompt (alt+m to send immediately)',
          rule,
          '>',
          rule,
          'Model · ~/repo · main',
        ].join('\n'),
      } as Record<string, string>,
    };
    fake = await startFakeHerdr({
      'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
      'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
      'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
      'pane.read': (p: { pane_id: string }) => ({ type: 'pane_read', read: { text: state.visibleByPane[p.pane_id] ?? '', revision: 1, truncated: false } }),
      'pane.process_info': () => ({ process_info: { foreground_process_group_id: 5100, foreground_processes: [] } }),
      'agent.prompt': () => ({ type: 'agent_prompt' }),
    });
    const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
    const auth = authDeps(config);
    const agentsSvc = new AgentService({ herdr, config, procStart: async () => 5678 });
    const pending = new PendingInputTracker();
    const uploads = new UploadStore({ root: config.paths.uploadDir });
    app = await buildApp({
      config,
      staticDir: staticDir(),
      plugins: [
        apiRoutes({ agents: agentsSvc, pending, uploads, herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices }),
        // 长 agentsMs 避免列表轮询干扰 pane.read 计数，短 watchMs 观察单次 WatchPoll 复用
        liveRoutes({ agents: agentsSvc, pending, herdr, config, sessions: auth.sessions, devices: auth.devices, intervals: { agentsMs: 1000, watchMs: 40 } }),
      ],
    });
    await app.ready();
    const cookie = loginCookie(auth);

    const { ws, msgs } = await connect(cookie);
    await until(() => of(msgs, 'agents').length >= 1);
    fake.calls.length = 0;
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p2', terminal: false }));

    // 首次 Codex 屏幕观测同时拿到 activity 和 pending_inputs，且只发 1 次 pane.read
    await until(() => of(msgs, 'activity').length >= 1 && of(msgs, 'pending_inputs').some((m) => m.paneId === 'w1:p2' && m.pending?.items.length === 1));
    const readsAfterFirst = fake.calls.filter((c) => c.method === 'pane.read' && c.params.pane_id === 'w1:p2').length;
    expect(readsAfterFirst).toBe(1);
    expect(of(msgs, 'pending_inputs').at(-1)?.pending?.items[0]).toMatchObject({ text: '检查边界条件', mode: 'steer', state: 'observed' });

    // HTTP POST /prompt 立即追加 submitted 项，且 receipts.json / audit.log 不落盘消息正文
    const chatRes = await app.inject({ url: '/herdr/api/agents/w1%3Ap2/chat', headers: { ...ORIGIN, cookie } });
    const agentId = chatRes.json().agentId as string;
    const secretPrompt = '合成敏感排队正文-不可落盘';
    const post = await app.inject({
      method: 'POST',
      url: '/herdr/api/agents/w1%3Ap2/prompt',
      headers: { ...ORIGIN, cookie, 'x-herdr-agent': agentId, 'x-herdr-operation': '11111111-2222-4333-8444-555555555555' },
      payload: { text: secretPrompt },
    });
    expect(post.statusCode).toBe(200);
    await until(() => of(msgs, 'pending_inputs').at(-1)?.pending?.items.length === 2);
    expect(of(msgs, 'pending_inputs').at(-1)?.pending?.items[1]).toMatchObject({ text: secretPrompt, state: 'submitted' });

    // 验证 AGY 同时支持原生屏幕观测与 POST /prompt submitted 过渡态
    ws.send(JSON.stringify({ type: 'watch', paneId: 'w1:p3', terminal: false }));
    await until(() => of(msgs, 'pending_inputs').some((m) => m.paneId === 'w1:p3' && m.pending?.items.length === 1));
    expect(of(msgs, 'pending_inputs').findLast((m) => m.paneId === 'w1:p3')?.pending?.items[0]).toMatchObject({
      text: 'agy queued prompt', mode: 'unknown', state: 'observed',
    });
    const agyChat = await app.inject({ url: '/herdr/api/agents/w1%3Ap3/chat', headers: { ...ORIGIN, cookie } });
    const agyId = agyChat.json().agentId as string;
    const agyPost = await app.inject({
      method: 'POST',
      url: '/herdr/api/agents/w1%3Ap3/prompt',
      headers: { ...ORIGIN, cookie, 'x-herdr-agent': agyId },
      payload: { text: 'agy second message' },
    });
    expect(agyPost.statusCode).toBe(200);
    await until(() => of(msgs, 'pending_inputs').findLast((m) => m.paneId === 'w1:p3')?.pending?.items.length === 2);

    // 未接入原生观测的 agent 仍不制造虚假排队
    const otherChat = await app.inject({ url: '/herdr/api/agents/w1%3Ap4/chat', headers: { ...ORIGIN, cookie } });
    const otherId = otherChat.json().agentId as string;
    const otherPost = await app.inject({
      method: 'POST',
      url: '/herdr/api/agents/w1%3Ap4/prompt',
      headers: { ...ORIGIN, cookie, 'x-herdr-agent': otherId },
      payload: { text: 'unsupported agent prompt' },
    });
    expect(otherPost.statusCode).toBe(200);
    expect(pending.snapshot('w1:p4').pending).toBeNull();

    // 验证 audit.log 与 receipts.json 均不含排队消息正文
    const auditText = readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8');
    expect(auditText).not.toContain(secretPrompt);
    await app.close();
    app = null;
    const receiptsPath = join(config.paths.dataDir, 'receipts.json');
    const receiptsText = readFileSync(receiptsPath, 'utf8');
    expect(receiptsText).not.toContain(secretPrompt);
  });
});
