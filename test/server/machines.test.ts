import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import { loadSatelliteConfig, type Config } from '../../src/server/config.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { buildApp } from '../../src/server/http/app.js';
import { apiRoutes } from '../../src/server/http/api-routes.js';
import { launchRoutes } from '../../src/server/http/launch-routes.js';
import { uploadRoutes } from '../../src/server/http/upload-routes.js';
import { AgentDetector } from '../../src/server/launch/agents.js';
import { Launcher } from '../../src/server/launch/launcher.js';
import { SessionCatalog } from '../../src/server/launch/sessions.js';
import { liveRoutes } from '../../src/server/live/hub.js';
import { buildId } from '../../src/server/machines/build.js';
import { MachineFleet } from '../../src/server/machines/fleet.js';
import { MachineLink, awaitReady, deviceHeader, http2Duplex, type Connector } from '../../src/server/machines/link.js';
import { startSatellite, type Satellite } from '../../src/server/machines/satellite.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import { localId, machineOf, withMachine } from '../../src/shared/machines.js';
import type { AgentPage, AgentsSnapshot, ScreenSnapshot, ServerMsg, WorkspaceLaunchInfo } from '../../src/shared/types.js';
import { authDeps, loginCookie, ORIGIN, staticDir } from '../helpers/auth.js';
import { prompt, reply } from '../helpers/claudeGen.js';
import { testConfig } from '../helpers/config.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';

const MACHINE = 'build-box';
const REMOTE_PANE = `/herdr/api/agents/${MACHINE}~w1%3Ap1`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

let app: FastifyInstance | null = null;
let fleet: MachineFleet | null = null;
const fakes: FakeHerdr[] = [];
const satellites: Array<Promise<Satellite>> = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
  fleet?.close();
  for (const s of satellites.splice(0)) await (await s).close();
  for (const f of fakes.splice(0)) await f.close();
  app = null;
  fleet = null;
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

function agent(p: Partial<RawAgent> & { pane_id: string }): RawAgent {
  return {
    workspace_id: 'w1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'idle', cwd: '/repo/p', revision: 1, state_change_seq: 1,
    agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' }, ...p,
  };
}

/** 一台机器上的 herdr 和对话记录：本机和远程各用一份。 */
async function workstation(config: Config, label: string, agents: RawAgent[], said: string) {
  const projects = mkdtempSync(join(tmpdir(), 'hw-proj-'));
  mkdirSync(join(projects, '-repo-p'));
  const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
  writeFileSync(transcript, [prompt('你好'), reply(said)].join('\n') + '\n');
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const state = { agents };
  const fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label }] }),
    'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
    'pane.list': () => ({ type: 'pane_list', panes: state.agents.map((a) => ({ pane_id: a.pane_id, workspace_id: a.workspace_id, tab_id: a.tab_id, cwd: a.cwd })) }),
    'pane.read': () => ({ type: 'pane_read', read: { text: `${label} screen`, revision: 3, truncated: false } }),
    'pane.process_info': () => ({ process_info: { foreground_process_group_id: 4000, foreground_processes: [] } }),
    'agent.prompt': () => ({ type: 'agent_prompt' }),
  });
  fakes.push(fake);
  config.herdr.socket = fake.socketPath;
  return { fake, state, transcript };
}

function remoteConfig(): Config {
  const dir = mkdtempSync(join(tmpdir(), 'hw-sat-'));
  const config = loadSatelliteConfig(join(dir, 'missing.toml'));
  config.paths.dataDir = join(dir, 'data');
  config.paths.stateDir = join(dir, 'state');
  config.paths.agyBrain = join(dir, 'agy-brain');
  config.paths.uploadDir = join(dir, 'uploads');
  return config;
}

type Link = { input: PassThrough; output: Writable };

/** 用一对内存里的流代替 ssh：每次连接起一个新的助手进程（就在测试进程里）。 */
async function setup(opts: { connector?: (start: () => Link) => Link; localAgents?: RawAgent[] } = {}) {
  const config = testConfig((toml) => `${toml}\n[[machines]]\nname = "${MACHINE}"\n`);
  const local = await workstation(config, 'here', opts.localAgents ?? [agent({ pane_id: 'w1:p1' })], '本机的回答');
  const remoteCfg = remoteConfig();
  const remote = await workstation(remoteCfg, 'there', [agent({ pane_id: 'w1:p1', cwd: '/repo/p' })], '远程的回答');

  const links: Link[] = [];
  const start = (): Link => {
    const input = new PassThrough();
    const output = new PassThrough();
    satellites.push(startSatellite(remoteCfg, { input: output, output: input }, { intervals: { agentsMs: 40, watchMs: 30 } }));
    return { input, output };
  };
  let connections = 0;
  const connector: Connector = () => {
    connections++;
    const link = opts.connector ? opts.connector(start) : start();
    links.push(link);
    return { ...link, stderr: () => '', kill: () => { link.input.destroy(); link.output.destroy(); } };
  };
  fleet = new MachineFleet({ machines: config.machines, connector, timing: { connectMs: 500, listMs: 1000, listWaitMs: 150, retryMs: [50] } });

  const auth = authDeps(config);
  const herdr = new HerdrClient({ socketPath: config.herdr.socket, timeoutMs: 1000 });
  const agents = new AgentService({ herdr, config });
  const uploads = new UploadStore({ root: config.paths.uploadDir });
  const deps = {
    agents, herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices, uploads, machines: fleet,
    launch: { detector: new AgentDetector({ override: ['claude'] }), catalog: new SessionCatalog({ config }), launcher: new Launcher({ herdr }) },
  };
  app = await buildApp({
    config, staticDir: staticDir(),
    plugins: [apiRoutes(deps), launchRoutes(deps), uploadRoutes(deps), liveRoutes({ ...deps, intervals: { agentsMs: 40, watchMs: 30 } })],
  });
  await app.ready();
  const cookie = loginCookie(auth);
  const headers = { ...ORIGIN, cookie };
  const get = (url: string, extra: Record<string, string> = {}) => app!.inject({ method: 'GET', url, headers: { ...headers, ...extra } });
  /** 第一次取列表只是开始连接，连上之后才有远程机器的 agent。 */
  const listed = async (): Promise<AgentsSnapshot> => {
    let snapshot: AgentsSnapshot | null = null;
    await until(() => {
      void get('/herdr/api/agents').then((r) => { snapshot = r.json(); });
      return snapshot?.machines?.[0]?.state !== undefined && snapshot.machines[0].state !== 'connecting';
    });
    return snapshot!;
  };
  const audit = () => readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { config, remoteCfg, local, remote, headers, get, listed, audit, links, connections: () => connections };
}

async function connect(cookie: string) {
  const msgs: ServerMsg[] = [];
  const ws = await app!.injectWS('/herdr/api/live', { headers: { ...ORIGIN, cookie } }, {
    onInit: (socket) => { socket.on('message', (d) => msgs.push(JSON.parse(String(d)) as ServerMsg)); },
  });
  sockets.push(ws);
  return { ws, msgs };
}

describe('machine ids', () => {
  it('prefixes remote ids and leaves local ones alone', () => {
    expect(withMachine('build-box', 'w1:p1')).toBe('build-box~w1:p1');
    expect(machineOf('build-box~w1:p1')).toBe('build-box');
    expect(localId('build-box~w1:p1')).toBe('w1:p1');
    expect(machineOf('w1:p1')).toBeNull();
    expect(localId('w1:p1')).toBe('w1:p1');
    // 不是合法的机器名就不当作前缀
    expect(machineOf('~w1:p1')).toBeNull();
    expect(machineOf('-x~w1')).toBeNull();
  });
});

describe('satellite handshake', () => {
  it('skips whatever the login shell printed before the marker', async () => {
    const input = new PassThrough();
    const ready = awaitReady(input, 500);
    input.write('Welcome to build-box\nlast login: today\nherdr-web-satel');
    input.write(`lite:ready:${'a'.repeat(16)}\nBYTES`);
    const { handshake, rest } = await ready;
    expect(handshake).toEqual({ state: 'ready', build: 'a'.repeat(16) });
    expect(String(rest.read())).toBe('BYTES');
  });

  it('reports a machine that does not have this version installed', async () => {
    const input = new PassThrough();
    const ready = awaitReady(input, 500);
    input.write('herdr-web-satellite:missing\n');
    expect((await ready).handshake).toEqual({ state: 'missing' });
  });

  it('gives up on a closed stream, an unknown marker and endless noise', async () => {
    const closed = new PassThrough();
    const a = awaitReady(closed, 500);
    closed.end();
    await expect(a).rejects.toThrow('machine unavailable');

    const odd = new PassThrough();
    const b = awaitReady(odd, 500);
    odd.write('herdr-web-satellite:ready:not-a-build\n');
    await expect(b).rejects.toThrow('machine unavailable');

    const noisy = new PassThrough();
    const c = awaitReady(noisy, 500);
    noisy.write(Buffer.alloc(70 * 1024, 120));
    await expect(c).rejects.toThrow('machine unavailable');

    await expect(awaitReady(new PassThrough(), 30)).rejects.toThrow('machine unavailable');
  });
});

describe('remote machines', () => {
  it('lists remote agents after the local ones, with the machine name in their ids', async () => {
    const { listed } = await setup();
    const snapshot = await listed();
    expect(snapshot.machines).toEqual([{ name: MACHINE, state: 'ok' }]);
    expect(snapshot.groups.map((g) => [g.workspaceId, g.label, g.machine])).toEqual([
      ['w1', 'here', undefined],
      [`${MACHINE}~w1`, 'there', MACHINE],
    ]);
    const remote = snapshot.groups[1]!.agents[0]!;
    expect(remote).toMatchObject({ paneId: `${MACHINE}~w1:p1`, workspaceId: `${MACHINE}~w1`, chatMode: 'chat', preview: '远程的回答' });
    expect(snapshot.groups[0]!.agents[0]).toMatchObject({ paneId: 'w1:p1', preview: '本机的回答' });
  });

  it('reads the conversation from the remote machine and keeps local panes local', async () => {
    const { get } = await setup();
    const remote = await get(`${REMOTE_PANE}/chat`);
    expect(remote.statusCode).toBe(200);
    const page = remote.json() as AgentPage;
    expect(page.mode).toBe('chat');
    expect(JSON.stringify(page)).toContain('远程的回答');
    expect(JSON.stringify(page)).not.toContain('本机的回答');
    expect(page.agentId).toMatch(/^[a-f0-9]{64}$/);

    const local = await get('/herdr/api/agents/w1%3Ap1/chat');
    expect(JSON.stringify(local.json())).toContain('本机的回答');
  });

  it('sends only the start of a long remote message and reads the rest from that machine', async () => {
    const { get, remote } = await setup();
    const long = Array.from({ length: 600 }, (_, i) => `远程日志 ${i}`).join('\n');
    writeFileSync(remote.transcript, [prompt(long), reply('好')].join('\n') + '\n');
    const page = (await get(`${REMOTE_PANE}/chat`, { 'x-herdr-compact': '1' })).json() as { items: Array<{ text: string; textToken?: string }> };
    const msg = page.items[0]!;
    expect(long.startsWith(msg.text) && msg.text.length < 2000).toBe(true);
    const full = await get(`${REMOTE_PANE}/message`, { 'x-herdr-message': msg.textToken! });
    expect(full.statusCode).toBe(200);
    expect(full.json()).toEqual({ text: long });
    // 这个位置是远程机器签发的，拿到本机的窗格上不认
    expect((await get('/herdr/api/agents/w1%3Ap1/message', { 'x-herdr-message': msg.textToken! })).statusCode).toBe(409);
  });

  it('compresses a large remote answer like a local one', async () => {
    const { get, remote } = await setup();
    appendFileSync(remote.transcript, reply('长'.repeat(3000)) + '\n');
    const res = await get(`${REMOTE_PANE}/chat`, { 'accept-encoding': 'gzip' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
  });

  it('sends a prompt to the remote pane under its own id and records it on both machines', async () => {
    const { get, headers, remote, local, audit, remoteCfg } = await setup();
    const { agentId } = (await get(`${REMOTE_PANE}/chat`)).json() as AgentPage;
    const sent = await app!.inject({
      method: 'POST', url: `${REMOTE_PANE}/prompt`,
      headers: { ...headers, 'x-herdr-agent': agentId!, 'x-herdr-operation': '11111111-1111-4111-8111-111111111111' },
      payload: { text: '继续' },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ ok: true });
    expect(remote.fake.calls.filter((c) => c.method === 'agent.prompt').map((c) => c.params)).toEqual([{ target: 'w1:p1', text: '继续' }]);
    expect(local.fake.calls.some((c) => c.method === 'agent.prompt')).toBe(false);
    expect(audit().at(-1)).toMatchObject({ action: 'prompt', machine: MACHINE, paneId: `${MACHINE}~w1:p1`, outcome: 'done' });
    const there = readFileSync(join(remoteCfg.paths.stateDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(there.at(-1)).toMatchObject({ action: 'prompt', paneId: 'w1:p1', outcome: 'done' });

    // 带着同一个操作 ID 重试：远程机器认得，不会再发一遍
    const again = await app!.inject({
      method: 'POST', url: `${REMOTE_PANE}/prompt`,
      headers: { ...headers, 'x-herdr-agent': agentId!, 'x-herdr-operation': '11111111-1111-4111-8111-111111111111' },
      payload: { text: '继续' },
    });
    expect(again.statusCode).toBe(200);
    expect(remote.fake.calls.filter((c) => c.method === 'agent.prompt')).toHaveLength(1);
  });

  it('requires a signed-in phone and the right origin before anything reaches the remote machine', async () => {
    const { headers, remote } = await setup();
    const before = remote.fake.calls.length;
    const anonymous = await app!.inject({ method: 'GET', url: `${REMOTE_PANE}/chat`, headers: ORIGIN });
    expect(anonymous.statusCode).toBe(401);
    const foreign = await app!.inject({
      method: 'POST', url: `${REMOTE_PANE}/text`, headers: { ...headers, origin: 'https://evil.test' }, payload: { text: 'x' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(remote.fake.calls.length).toBe(before);
  });

  it('puts the machine name back into ids in the answers that carry them', async () => {
    const { get } = await setup();
    const screen = (await get(`${REMOTE_PANE}/screen`)).json() as ScreenSnapshot;
    expect(screen).toMatchObject({ paneId: `${MACHINE}~w1:p1`, text: 'there screen' });

    const info = (await get(`/herdr/api/launch/workspaces/${MACHINE}~w1`)).json() as WorkspaceLaunchInfo;
    expect(info).toMatchObject({ workspaceId: `${MACHINE}~w1`, label: 'there' });

    const options = (await get('/herdr/api/launch/options', { 'x-herdr-machine': MACHINE })).json() as { workspaces: Array<{ workspaceId: string; label: string }> };
    expect(options.workspaces).toEqual([expect.objectContaining({ workspaceId: `${MACHINE}~w1`, label: 'there' })]);
    const here = (await get('/herdr/api/launch/options')).json() as { workspaces: Array<{ workspaceId: string; label: string }> };
    expect(here.workspaces).toEqual([expect.objectContaining({ workspaceId: 'w1', label: 'here' })]);
  });

  it('moves a workspace on its own machine and never across machines', async () => {
    const { headers, local, remote, audit } = await setup();
    remote.fake.setHandler('workspace.list', () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'a' }, { workspace_id: 'w2', number: 2, label: 'b' }] }));
    remote.fake.setHandler('workspace.move_block', () => ({ type: 'workspace_list', workspaces: [] }));
    const move = (id: string, before: string | null) => app!.inject({
      method: 'POST', url: `/herdr/api/launch/workspaces/${id}/move`, headers, payload: { before },
    });
    const moves = (s: typeof remote) => s.fake.calls.filter((c) => c.method === 'workspace.move_block').map((c) => c.params);
    expect((await move(`${MACHINE}~w2`, `${MACHINE}~w1`)).json()).toEqual({ ok: true });
    expect((await move(`${MACHINE}~w1`, null)).json()).toEqual({ ok: true });
    expect(moves(remote)).toEqual([{ workspace_ids: ['w2'], before_workspace_id: 'w1' }, { workspace_ids: ['w1'], before_workspace_id: null }]);
    expect(audit().at(-1)).toMatchObject({ action: 'move_workspace', machine: MACHINE, workspaceId: `${MACHINE}~w1`, outcome: 'done' });
    expect((await move(`${MACHINE}~w2`, 'w1')).statusCode).toBe(400);
    expect((await move('w1', `${MACHINE}~w1`)).statusCode).toBe(400);
    expect([moves(remote).length, moves(local).length]).toEqual([2, 0]);
  });

  it('turns down machines that are not configured', async () => {
    const { get } = await setup();
    expect((await get('/herdr/api/agents/other-box~w1%3Ap1/chat')).statusCode).toBe(404);
    expect((await get('/herdr/api/launch/options', { 'x-herdr-machine': 'other-box' })).json()).toEqual({ error: 'machine_unknown' });
    expect((await get('/herdr/api/launch/options', { 'x-herdr-machine': '-oProxyCommand=x' })).statusCode).toBe(400);
    // 路径和请求头指向不同的机器
    expect((await get(`${REMOTE_PANE}/chat`, { 'x-herdr-machine': 'other-box' })).statusCode).toBe(404);
  });

  it('stores an attachment on the remote machine when the agent lives there', async () => {
    const { headers, config, remoteCfg, get } = await setup();
    const socket = join(mkdtempSync(join(tmpdir(), 'hw-sock-')), 'gw.sock');
    await app!.listen({ path: socket });
    const saved = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({
        socketPath: socket, method: 'POST', path: '/herdr/api/uploads?kind=image',
        headers: {
          host: 'example.com', origin: headers.origin, cookie: headers.cookie, 'content-type': 'application/octet-stream',
          'content-length': String(PNG.length), 'x-herdr-upload-name': 'shot.png', 'x-herdr-machine': MACHINE,
        },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end(PNG);
    });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body)).toMatchObject({ name: 'shot.png' });
    const stored = readdirSync(remoteCfg.paths.uploadDir).flatMap((d) => readdirSync(join(remoteCfg.paths.uploadDir, d)));
    expect(stored).toContain('shot.png');
    expect(() => readdirSync(config.paths.uploadDir)).toThrow();

    // 大一些的文件要分很多次传：字节数和内容都要对得上
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i);
    const sent = await new Promise<number>((resolve, reject) => {
      const req = request({
        socketPath: socket, method: 'POST', path: '/herdr/api/uploads?kind=file',
        headers: {
          host: 'example.com', origin: headers.origin, cookie: headers.cookie, 'content-type': 'application/octet-stream',
          'content-length': String(big.length), 'x-herdr-upload-name': 'data.bin', 'x-herdr-machine': MACHINE,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(big);
    });
    expect(sent).toBe(200);
    const dir = readdirSync(remoteCfg.paths.uploadDir).find((d) => readdirSync(join(remoteCfg.paths.uploadDir, d)).includes('data.bin'))!;
    expect(readFileSync(join(remoteCfg.paths.uploadDir, dir, 'data.bin')).equals(big)).toBe(true);

    // 手机中途放弃上传：远程机器上不留半个文件，之后的请求照常
    const controller = new AbortController();
    const cut = request({
      socketPath: socket, method: 'POST', path: '/herdr/api/uploads?kind=file', signal: controller.signal,
      headers: {
        host: 'example.com', origin: headers.origin, cookie: headers.cookie, 'content-type': 'application/octet-stream',
        'content-length': String(big.length), 'x-herdr-upload-name': 'cut.bin', 'x-herdr-machine': MACHINE,
      },
    });
    cut.on('error', () => {});
    cut.write(big.subarray(0, 256 * 1024));
    await sleep(100);
    controller.abort();
    await sleep(200);
    const kept = readdirSync(remoteCfg.paths.uploadDir).flatMap((d) => readdirSync(join(remoteCfg.paths.uploadDir, d)));
    expect(kept.sort()).toEqual(['data.bin', 'shot.png']);
    expect((await get(`${REMOTE_PANE}/chat`)).statusCode).toBe(200);
  });

  it('serves images from the remote machine unchanged, large ones included', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hw-remote-cwd-'));
    const { get, remote, headers } = await setup();
    remote.state.agents = [agent({ pane_id: 'w1:p1', cwd })];
    const large = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024, 5)]);
    writeFileSync(join(cwd, 'shot.png'), PNG);
    writeFileSync(join(cwd, 'large.png'), large);
    writeFileSync(remote.transcript, reply('![预览](./shot.png)\n![大图](./large.png)') + '\n');
    const page = (await get(`${REMOTE_PANE}/chat`)).json() as { items: Array<{ images: Array<{ id: string }> }> };
    const [small, big] = page.items[0]!.images;

    const image = await get(`${REMOTE_PANE}/images/${small!.id}`);
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cache-control']).toBe('no-store');
    expect(image.rawPayload).toEqual(PNG);
    expect((await get(`${REMOTE_PANE}/images/${big!.id}`)).rawPayload.equals(large)).toBe(true);

    const head = await app!.inject({ method: 'HEAD', url: `${REMOTE_PANE}/images/${small!.id}`, headers });
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload).toHaveLength(0);
    const preview = await get(`${REMOTE_PANE}/images/${big!.id}?preview=1`);
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/webp');
    expect(preview.rawPayload.length).toBeLessThan(1024);
    expect((await get(`${REMOTE_PANE}/images/${small!.id}0`)).json()).toEqual({ error: 'image_unavailable' });
  });

  it('says so when the machine cannot be reached, and keeps showing the local agents', async () => {
    const { listed, get, headers } = await setup({
      connector: () => {
        const input = new PassThrough();
        input.end();
        return { input, output: new PassThrough() };
      },
    });
    const snapshot = await listed();
    expect(snapshot.machines).toEqual([{ name: MACHINE, state: 'unreachable' }]);
    expect(snapshot.groups.map((g) => g.workspaceId)).toEqual(['w1']);
    await sleep(60);
    const chat = await get(`${REMOTE_PANE}/chat`);
    expect(chat.statusCode).toBe(503);
    expect(chat.json()).toEqual({ error: 'machine_unavailable' });
    const write = await app!.inject({ method: 'POST', url: `${REMOTE_PANE}/text`, headers, payload: { text: 'x' } });
    expect(write.json()).toEqual({ error: 'machine_unavailable' });
  });

  it('does not hold up the local list while a remote machine is slow to answer', async () => {
    const { listed, get, remote } = await setup();
    expect((await listed()).groups).toHaveLength(2);
    // 远程机器上的 herdr 变慢：每次查询 400 毫秒
    const slow = (result: unknown) => async () => {
      await sleep(400);
      return result;
    };
    remote.fake.setHandler('workspace.list', slow({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'slow' }] }));
    const t0 = Date.now();
    const during = (await get('/herdr/api/agents')).json() as AgentsSnapshot;
    expect(Date.now() - t0).toBeLessThan(350);
    // 来不及的这一次先用上一次的结果
    expect(during.groups.map((g) => g.label)).toEqual(['here', 'there']);
    expect(during.machines).toEqual([{ name: MACHINE, state: 'ok' }]);
    let label = '';
    await until(() => {
      void get('/herdr/api/agents').then((r) => { label = (r.json() as AgentsSnapshot).groups[1]?.label ?? ''; });
      return label === 'slow';
    });
    expect(fleet!.ready(MACHINE)).toBe(true);
  });

  it('reports a machine that runs another version instead of talking to it', async () => {
    const { listed } = await setup({
      connector: () => {
        const input = new PassThrough();
        input.write(`herdr-web-satellite:ready:${'0'.repeat(16)}\n`);
        return { input, output: new PassThrough() };
      },
    });
    expect(buildId()).not.toBe('0'.repeat(16));
    expect((await listed()).machines).toEqual([{ name: MACHINE, state: 'outdated' }]);
  });

  it('reconnects after the connection drops', async () => {
    const { listed, links, connections, get } = await setup();
    expect((await listed()).groups).toHaveLength(2);
    links[0]!.input.destroy();
    await until(() => !fleet!.ready(MACHINE));
    await sleep(60);
    await until(() => {
      void get('/herdr/api/agents');
      return fleet!.ready(MACHINE);
    });
    expect(connections()).toBe(2);
    expect((await listed()).groups).toHaveLength(2);
  });

  it('pushes new remote messages to a phone that watches a remote pane', async () => {
    const { get, headers, remote, listed } = await setup();
    await listed();
    const page = (await get(`${REMOTE_PANE}/chat`, { 'x-herdr-compact': '1' })).json() as Extract<AgentPage, { mode: 'chat' }>;
    const { ws, msgs } = await connect(headers.cookie);
    await until(() => msgs.some((m) => m.type === 'agents' && m.snapshot.groups.length === 2));
    ws.send(JSON.stringify({
      type: 'watch', paneId: `${MACHINE}~w1:p1`, terminal: false, after: page.end, transcriptId: page.transcriptId,
      page: { reason: null, verified: true },
    }));
    await sleep(120);
    appendFileSync(remote.transcript, reply('远程的新消息') + '\n');
    await until(() => msgs.some((m) => m.type === 'chat_upsert'));
    const upsert = msgs.find((m) => m.type === 'chat_upsert') as Extract<ServerMsg, { type: 'chat_upsert' }>;
    expect(upsert.paneId).toBe(`${MACHINE}~w1:p1`);
    expect(JSON.stringify(upsert.items)).toContain('远程的新消息');
    // 列表只由网关自己合并后推送：远程机器的列表不会原样转给手机
    expect(msgs.filter((m) => m.type === 'agents').every((m) => m.type === 'agents' && m.snapshot.groups[0]!.workspaceId === 'w1')).toBe(true);
  });

  it('shows the terminal of a remote pane with the machine name in its id', async () => {
    const { headers, listed } = await setup();
    await listed();
    const { ws, msgs } = await connect(headers.cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: `${MACHINE}~w1:p1`, terminal: true }));
    await until(() => msgs.some((m) => m.type === 'screen'));
    const screen = msgs.find((m) => m.type === 'screen') as Extract<ServerMsg, { type: 'screen' }>;
    expect(screen.snapshot).toMatchObject({ paneId: `${MACHINE}~w1:p1`, text: 'there screen' });
  });

  it('asks the phone to reload after the remote connection was lost and came back', async () => {
    const { get, headers, links, listed } = await setup();
    await listed();
    const page = (await get(`${REMOTE_PANE}/chat`, { 'x-herdr-compact': '1' })).json() as Extract<AgentPage, { mode: 'chat' }>;
    const { ws, msgs } = await connect(headers.cookie);
    ws.send(JSON.stringify({
      type: 'watch', paneId: `${MACHINE}~w1:p1`, terminal: false, after: page.end, transcriptId: page.transcriptId,
      page: { reason: null, verified: true },
    }));
    await sleep(100);
    links[0]!.input.destroy();
    await until(() => msgs.some((m) => m.type === 'chat_reset'), 5000);
    expect(msgs.find((m) => m.type === 'chat_reset')).toEqual({ type: 'chat_reset', paneId: `${MACHINE}~w1:p1` });
  });

  it('closes a remote live stream cleanly when ssh stdout ends while stdin is still shutting down', async () => {
    let finishFinal: (() => void) | null = null;
    const { headers, links, listed } = await setup({
      connector: (start) => {
        const inner = start();
        const output = new Writable({
          write(chunk, encoding, cb) {
            if (inner.output.destroyed) return cb();
            if (inner.output.write(chunk, encoding)) cb();
            else inner.output.once('drain', cb);
          },
          final(cb) {
            finishFinal = () => {
              inner.output.end();
              cb();
            };
          },
          destroy(err, cb) {
            inner.output.destroy();
            cb(err);
          },
        });
        return { input: inner.input, output };
      },
    });
    await listed();
    const { ws, msgs } = await connect(headers.cookie);
    ws.send(JSON.stringify({ type: 'watch', paneId: `${MACHINE}~w1:p1`, terminal: true }));
    await until(() => msgs.some((m) => m.type === 'screen'));

    // 模拟 ssh 收到信号后 stdout 先到 EOF，此时 stdin 尚未结束；紧接着手机连接断开触发 LiveHub.remove -> relay.close
    links[0]!.input.end();
    await sleep(20);
    ws.terminate();
    await until(() => !fleet!.ready(MACHINE));
    finishFinal?.();
  });

  it('closes a satellite cleanly when gateway stdin ends while stdout is still shutting down', async () => {
    const remoteCfg = remoteConfig();
    await workstation(remoteCfg, 'there', [agent({ pane_id: 'w1:p1', cwd: '/repo/p' })], '远程的回答');
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    let finishFinal: (() => void) | null = null;
    const stdout = new Writable({
      write(chunk, encoding, cb) {
        if (s2c.destroyed) return cb();
        if (s2c.write(chunk, encoding)) cb();
        else s2c.once('drain', cb);
      },
      final(cb) {
        finishFinal = () => {
          s2c.end();
          cb();
        };
      },
      destroy(err, cb) {
        s2c.destroy();
        cb(err);
      },
    });
    const sat = await startSatellite(remoteCfg, { input: c2s, output: stdout }, { intervals: { agentsMs: 40, watchMs: 30 } });
    satellites.push(Promise.resolve(sat));
    const { rest } = await awaitReady(s2c, 500);
    const link = new MachineLink(http2Duplex(rest, c2s));
    const stream = link.live(deviceHeader('dev-1'))!;
    const gotScreen = new Promise<void>((resolve) => {
      stream.setEncoding('utf8');
      stream.on('data', (text: string) => { if (text.includes('"screen"')) resolve(); });
    });
    stream.write(`${JSON.stringify({ type: 'watch', paneId: 'w1:p1', terminal: true })}\n`);
    await gotScreen;

    // 网关一侧结束 stdin 时助手进程的 stdout 仍在收尾：助手进程关闭流和会话不能触发内部断言
    c2s.end();
    await sleep(20);
    await sat.close();
    await sat.closed;
    link.close();
    finishFinal?.();
  });
});
