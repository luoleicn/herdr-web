import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { launchRoutes } from '../../src/server/http/launch-routes.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { AgentDetector } from '../../src/server/launch/agents.js';
import { SessionCatalog } from '../../src/server/launch/sessions.js';
import { Launcher } from '../../src/server/launch/launcher.js';
import { buildDeps } from '../../src/server/main.js';
import type { DirInfo, SessionItem } from '../../src/shared/types.js';
import { startFakeHerdr, type FakeHerdr, type Handler } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, staticDir, ORIGIN } from '../helpers/auth.js';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const OP = 'aabbccdd-10aa-40bb-8c00-aabbccddee01';
const op = (n: number) => `aabbccdd-10aa-40bb-8c00-aabbccddee${String(n).padStart(2, '0')}`;

let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;
let home: string;
let repoDir: string;
let qDir: string;
let projects: string;

afterEach(async () => {
  await app?.close();
  await fake?.close();
  app = null;
  fake = null;
});

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hw-lr-')));
  home = join(base, 'home');
  repoDir = join(home, 'code/p');
  qDir = join(home, 'code/q');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  mkdirSync(join(qDir, '.git'), { recursive: true });
  projects = join(base, 'projects');
  const session = (dir: string, id: string, cwd: string, task: string, answer: string) => {
    mkdirSync(join(projects, dir), { recursive: true });
    writeFileSync(join(projects, dir, `${id}.jsonl`), [
      { type: 'user', uuid: `u-${id}`, cwd, timestamp: '2026-12-06T00:00:00Z', isSidechain: false, message: { role: 'user', content: task } },
      { type: 'assistant', uuid: `a-${id}`, cwd, timestamp: '2026-12-06T00:00:01Z', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  };
  session('-p', ID_A, repoDir, '合成任务 A', '合成回复 A');
  session('-q', ID_B, qDir, '合成任务 B', '合成回复 B');
});

async function setup(extra: Record<string, Handler> = {}) {
  const config = testConfig();
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }, { workspace_id: 'w2', number: 2, label: 'empty' }] }),
    'pane.list': () => ({ type: 'pane_list', panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: repoDir, focused: true }] }),
    'agent.list': () => ({
      type: 'agent_list',
      agents: [{ pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'idle', cwd: repoDir, revision: 1, state_change_seq: 1, agent_session: { agent: 'claude', kind: 'id', value: ID_A } }],
    }),
    'pane.process_info': () => ({ process_info: { foreground_processes: [] } }),
    'workspace.create': () => ({ type: 'workspace_created', workspace: { workspace_id: 'w3' }, tab: { tab_id: 'w3:t1', workspace_id: 'w3' }, root_pane: { pane_id: 'w3:p1' } }),
    'tab.create': (p: { workspace_id: string }) => ({ type: 'tab_created', tab: { tab_id: `${p.workspace_id}:t9`, workspace_id: p.workspace_id }, root_pane: { pane_id: `${p.workspace_id}:p9` } }),
    'tab.close': () => ({ type: 'ok' }),
    'agent.start': (p: { name: string }) => ({ type: 'agent_started', agent: { name: p.name, launch_pending: true } }),
    'agent.wait': (p: { target: string }) => ({ type: 'agent_info', agent: { agent: p.target.split('-')[0], agent_status: 'idle', interactive_ready: true } }),
    'agent.prompt': () => ({ type: 'agent_prompt' }),
    ...extra,
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
  const auth = authDeps(config);
  const agents = new AgentService({ herdr, config, procStart: async (pid) => pid * 100 });
  app = await buildApp({
    config,
    staticDir: staticDir(),
    plugins: [launchRoutes({
      agents, herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices,
      launch: {
        home,
        detector: new AgentDetector({ override: ['claude', 'codex', 'agy'] }),
        catalog: new SessionCatalog({ config }),
        launcher: new Launcher({ herdr, startTimeoutMs: 500, replyMs: 500 }),
      },
    })],
  });
  const cookie = loginCookie(auth);
  const get = (path: string) => app!.inject({ url: `/herdr/api/launch${path}`, headers: { ...ORIGIN, cookie } });
  const post = (path: string, payload: object, id = OP) => app!.inject({
    method: 'POST', url: `/herdr/api/launch${path}`, payload, headers: { ...ORIGIN, cookie, 'x-herdr-operation': id },
  });
  return { config, cookie, get, post };
}

const sent = (method: string) => fake!.calls.filter((c) => c.method === method).map((c) => c.params);
const audit = (stateDir: string) => readFileSync(join(stateDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('launch routes', () => {
  it('requires login and same origin', async () => {
    const { cookie } = await setup();
    expect((await app!.inject({ url: '/herdr/api/launch/options', headers: { host: ORIGIN.host } })).statusCode).toBe(401);
    expect((await app!.inject({ method: 'POST', url: '/herdr/api/launch/workspaces', headers: { host: ORIGIN.host, cookie }, payload: { cwd: repoDir, label: 'p' } })).statusCode).toBe(403);
    expect(sent('workspace.create')).toHaveLength(0);
  });

  it('lists agents, recent directories and workspace main directories', async () => {
    const { get } = await setup();
    const o = (await get('/options')).json();
    expect(o.home).toBe(home);
    expect(o.agents).toEqual([
      { kind: 'claude', label: 'Claude', resumable: true },
      { kind: 'codex', label: 'Codex', resumable: true },
      { kind: 'agy', label: 'Antigravity', resumable: false },
    ]);
    expect(o.workspaces).toEqual([{ workspaceId: 'w1', label: 'p', mainDir: repoDir }, { workspaceId: 'w2', label: 'empty', mainDir: null }]);
    expect(o.recentDirs.map((d: DirInfo) => d.path)).toEqual([repoDir, qDir]);
    expect(o.recentDirs[0]).toMatchObject({ name: 'p', isGitRepo: true, warning: null });
  });

  it('moves a workspace in Herdr without touching anything else', async () => {
    const worktree = (linked: boolean) => ({ repo_key: '/r/.git', is_linked_worktree: linked });
    const { post, config } = await setup({
      'workspace.list': () => ({ type: 'workspace_list', workspaces: [
        { workspace_id: 'w3', number: 3, label: 'c' }, { workspace_id: 'w1', number: 1, label: 'a' },
        { workspace_id: 'w2', number: 2, label: 'repo', worktree: worktree(false) }, { workspace_id: 'w4', number: 4, label: 'fix', worktree: worktree(true) },
      ] }),
      'workspace.move_block': () => ({ type: 'workspace_list', workspaces: [] }),
    });
    const moves = () => sent('workspace.move_block').map((p) => [p.workspace_ids, p.before_workspace_id]);
    expect((await post('/workspaces/w3/move', { before: 'w1' }, op(1))).json()).toEqual({ ok: true });
    expect((await post('/workspaces/w1/move', { before: null }, op(2))).json()).toEqual({ ok: true });
    // 主仓库带着 worktree 一起移动，worktree 自己可以单独移动
    await post('/workspaces/w2/move', { before: 'w1' }, op(3));
    await post('/workspaces/w2/move', { before: 'w4' }, op(4));
    await post('/workspaces/w4/move', { before: 'w3' }, op(5));
    expect(moves()).toEqual([[['w3'], 'w1'], [['w1'], null], [['w2', 'w4'], 'w1'], [['w2', 'w4'], null], [['w4'], 'w3']]);
    // 同一次操作重试时不再移动
    await post('/workspaces/w4/move', { before: 'w3' }, op(5));
    expect(moves()).toHaveLength(5);
    expect(audit(config.paths.stateDir)[0]).toMatchObject({ action: 'move_workspace', workspaceId: 'w3', outcome: 'done' });
  });

  it('refuses to move unknown workspaces or to a bad place', async () => {
    const { post } = await setup({ 'workspace.move_block': () => ({ type: 'workspace_list', workspaces: [] }) });
    expect((await post('/workspaces/w9/move', { before: 'w1' }, op(1))).json()).toEqual({ error: 'workspace_not_found' });
    expect((await post('/workspaces/w1/move', { before: 'w9' }, op(2))).json()).toEqual({ error: 'workspace_not_found' });
    for (const [n, before] of [undefined, 'w1', 'build-box~w2', 5].entries()) {
      expect((await post('/workspaces/w1/move', { before }, op(10 + n))).json()).toEqual({ error: 'bad_request' });
    }
    expect(sent('workspace.move_block')).toHaveLength(0);
  });

  it('browses directories and reports bad paths', async () => {
    const { get } = await setup();
    const top = (await get('/dirs')).json();
    expect(top).toMatchObject({ path: home, warning: 'home' });
    expect(top.entries.map((e: { name: string }) => e.name)).toEqual(['code']);
    const bad = await get(`/dirs?path=${encodeURIComponent(join(home, 'nope'))}`);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'dir_not_found' });
  });

  it('defaults to the main directory, or home when the workspace has no panes', async () => {
    const { get } = await setup();
    const w1 = (await get('/workspaces/w1')).json();
    expect(w1).toMatchObject({ workspaceId: 'w1', label: 'p', defaultDir: { path: repoDir, warning: null } });
    expect(w1.usedDirs.map((d: DirInfo) => d.path)).toEqual([repoDir]);
    expect((await get('/workspaces/w2')).json().defaultDir).toMatchObject({ path: home, warning: 'home' });
    const missing = await get('/workspaces/w9');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'workspace_not_found' });
  });

  it('groups sessions of this workspace first and marks running ones', async () => {
    const { get } = await setup();
    const s = (await get('/workspaces/w1/sessions')).json();
    expect(s.here.map((i: SessionItem) => [i.title, i.runningPaneId])).toEqual([['合成任务 A', 'w1:p1']]);
    expect(s.other.map((i: SessionItem) => [i.title, i.cwdName, i.runningPaneId, i.maybeRunningPaneId])).toEqual([['合成任务 B', 'q', null, null]]);
    expect(JSON.stringify(s)).not.toContain(ID_A);
    expect(JSON.stringify(s)).not.toContain(ID_B);
    expect((await get('/workspaces/w1/sessions?q=%E4%BB%BB%E5%8A%A1%20b')).json().other).toHaveLength(1);
    expect((await get('/workspaces/w1/sessions?q=nothing')).json()).toEqual({ here: [], other: [] });
  });

  it('creates a workspace once per operation id and audits it without paths', async () => {
    const { post, config } = await setup();
    const send = () => post('/workspaces', { cwd: repoDir, label: ' demo ' });
    expect((await send()).json()).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
    expect((await send()).json()).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
    expect(sent('workspace.create')).toEqual([{ cwd: repoDir, label: 'demo', focus: false }]);
    expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'create_workspace', workspaceId: 'w3', outcome: 'done' });
    expect(readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8')).not.toContain(repoDir);
  });

  it('starts a new agent with a first message and audits it', async () => {
    const { post, config } = await setup();
    const r = await post('/workspaces/w1/agents', { kind: 'codex', cwd: repoDir, firstMessage: '合成消息' });
    expect(r.json()).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'sent' });
    expect(sent('agent.start')[0]).toMatchObject({ kind: 'codex', pane_id: 'w1:p9', args: ['-c', 'tui.terminal_title=["thread-name","project-name","thread-id"]'] });
    expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'start_agent', workspaceId: 'w1', paneId: 'w1:p9', kind: 'codex', resume: false, outcome: 'done' });
    expect(readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8')).not.toContain('合成消息');
  });

  it('starts one agent for concurrent retries of the same operation', async () => {
    const { post } = await setup({
      'agent.start': async (p: { name: string }) => {
        await new Promise((r) => setTimeout(r, 200));
        return { type: 'agent_started', agent: { name: p.name, launch_pending: true } };
      },
    });
    const body = { kind: 'codex', cwd: repoDir };
    const [a, b] = await Promise.all([post('/workspaces/w1/agents', body), post('/workspaces/w1/agents', body)]);
    expect(a.json()).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
    expect(b.json()).toEqual(a.json());
    expect(sent('agent.start')).toHaveLength(1);
    expect(sent('tab.create')).toHaveLength(1);
  });

  it('resumes a session with generated arguments in its own directory', async () => {
    const { get, post } = await setup();
    const token = (await get('/workspaces/w1/sessions')).json().other[0].token;
    const r = await post('/workspaces/w1/agents', { kind: 'claude', session: token });
    expect(r.json()).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
    expect(sent('tab.create')[0]).toMatchObject({ workspace_id: 'w1', cwd: qDir });
    expect(sent('agent.start')[0]).toMatchObject({ kind: 'claude', args: ['--resume', ID_B] });
  });

  it('opens the running pane instead of resuming a session twice', async () => {
    const { get, post } = await setup();
    const token = (await get('/workspaces/w1/sessions')).json().here[0].token;
    expect((await post('/workspaces/w1/agents', { kind: 'claude', session: token })).json()).toEqual({ state: 'running', paneId: 'w1:p1' });
    expect(sent('tab.create')).toHaveLength(0);
  });

  it('refuses to resume when the session directory is gone', async () => {
    const { get, post } = await setup();
    const token = (await get('/workspaces/w1/sessions')).json().other[0].token;
    rmSync(qDir, { recursive: true });
    const res = await post('/workspaces/w1/agents', { kind: 'claude', session: token });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'session_dir_missing' });
    expect(sent('tab.create')).toHaveLength(0);
  });

  it('rejects unknown kinds, resume for Antigravity, bad labels and unknown sessions', async () => {
    const { get, post } = await setup();
    const token = (await get('/workspaces/w1/sessions')).json().other[0].token;
    const gemini = await post('/workspaces/w1/agents', { kind: 'gemini', cwd: repoDir }, op(2));
    expect([gemini.statusCode, gemini.json()]).toEqual([409, { error: 'agent_unavailable' }]);
    expect((await post('/workspaces/w1/agents', { kind: 'agy', session: token }, op(3))).statusCode).toBe(400);
    expect((await post('/workspaces/w1/agents', { kind: 'codex', session: token }, op(4))).statusCode).toBe(400);
    expect((await post('/workspaces', { cwd: repoDir, label: '' }, op(5))).statusCode).toBe(400);
    expect((await post('/workspaces', { cwd: repoDir, label: 'x'.repeat(41) }, op(6))).statusCode).toBe(400);
    const unknown = await post('/workspaces/w1/agents', { kind: 'claude', session: '0'.repeat(64) }, op(7));
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: 'session_not_found' }]);
    expect((await post('/workspaces/w1/agents', { kind: 'codex' }, op(8))).statusCode).toBe(400);
    expect(sent('tab.create')).toHaveLength(0);
  });

  it('rejects a directory that does not exist', async () => {
    const { post } = await setup();
    const res = await post('/workspaces/w1/agents', { kind: 'codex', cwd: join(repoDir, 'nope') });
    expect([res.statusCode, res.json()]).toEqual([400, { error: 'dir_not_found' }]);
  });

  it('reports a closed workspace and a failed start with its reason', async () => {
    const { post, config } = await setup({ 'agent.wait': () => ({ error: { code: 'timeout', message: 'x' } }) });
    const closed = await post('/workspaces/w9/agents', { kind: 'codex', cwd: repoDir }, op(10));
    expect([closed.statusCode, closed.json()]).toEqual([404, { error: 'workspace_not_found' }]);
    const failed = await post('/workspaces/w1/agents', { kind: 'codex', cwd: repoDir }, op(11));
    expect([failed.statusCode, failed.json()]).toEqual([502, { error: 'launch_failed', detail: 'timeout' }]);
    expect(sent('tab.close')).toEqual([{ tab_id: 'w1:t9' }]);
    expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'start_agent', workspaceId: 'w1', outcome: 'failed' });
  });

  it('returns the last reply of a session for the confirmation sheet', async () => {
    const { get } = await setup();
    const token = (await get('/workspaces/w1/sessions')).json().other[0].token;
    expect((await get(`/sessions/${token}`)).json()).toEqual({ lastMessage: '合成回复 B' });
    expect((await get(`/sessions/${'0'.repeat(64)}`)).statusCode).toBe(404);
  });

  it('is wired into the gateway with the configured agent list', async () => {
    const deps = buildDeps(testConfig((t) => `${t}\n[launch]\nagents = ["codex"]\n`));
    expect(await deps.launch.detector.available()).toEqual(['codex']);
    expect(deps.launch.catalog).toBeInstanceOf(SessionCatalog);
    expect(deps.launch.launcher).toBeInstanceOf(Launcher);
  });
});
