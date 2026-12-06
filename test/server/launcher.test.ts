import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { Launcher, type StartRequest } from '../../src/server/launch/launcher.js';
import { startFakeHerdr, type FakeHerdr, type Handler } from '../helpers/fakeHerdr.js';

let fake: FakeHerdr | null = null;
let dir: string;
let other: string;

afterEach(async () => {
  await fake?.close();
  fake = null;
});

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hw-launch-')));
  dir = join(base, 'p');
  other = join(base, 'other');
  mkdirSync(dir);
  mkdirSync(other);
});

const ready = (kind: string) => ({ type: 'agent_info', agent: { agent: kind, agent_status: 'idle', interactive_ready: true, pane_id: 'w1:p9' } });

async function setup(extra: Record<string, Handler> = {}) {
  fake = await startFakeHerdr({
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }, { workspace_id: 'w3', number: 3, label: 'q' }] }),
    'workspace.create': () => ({ type: 'workspace_created', workspace: { workspace_id: 'w3' }, tab: { tab_id: 'w3:t1', workspace_id: 'w3' }, root_pane: { pane_id: 'w3:p1', cwd: dir } }),
    'tab.create': (p: { workspace_id: string }) => ({ type: 'tab_created', tab: { tab_id: `${p.workspace_id}:t9`, workspace_id: p.workspace_id }, root_pane: { pane_id: `${p.workspace_id}:p9` } }),
    'tab.close': () => ({ type: 'ok' }),
    'pane.list': () => ({ type: 'pane_list', panes: [{ pane_id: 'w3:p1', workspace_id: 'w3', tab_id: 'w3:t1', cwd: dir, focused: true }] }),
    'agent.list': () => ({ type: 'agent_list', agents: [] }),
    'agent.start': (p: { name: string; pane_id: string }) => ({ type: 'agent_started', agent: { name: p.name, pane_id: p.pane_id, launch_pending: true }, argv: [] }),
    'agent.wait': () => ready('codex'),
    'agent.prompt': () => ({ type: 'agent_prompt' }),
    ...extra,
  });
  const launcher = new Launcher({
    herdr: new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 }),
    startTimeoutMs: 300,
    replyMs: 300,
  });
  return launcher;
}

const calls = (method: string) => fake!.calls.filter((c) => c.method === method).map((c) => c.params);
const call = (method: string) => calls(method)[0];
const order = () => fake!.calls.map((c) => c.method);
const req = (over: Partial<StartRequest> = {}): StartRequest => ({
  workspaceId: 'w1', kind: 'codex', cwd: dir, args: [], firstMessage: null, rootPaneId: null, ...over,
});

describe('launcher', () => {
  it('creates a workspace without focus', async () => {
    const launcher = await setup();
    expect(await launcher.createWorkspace(dir, 'p')).toEqual({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
    expect(call('workspace.create')).toEqual({ cwd: dir, label: 'p', focus: false });
  });

  it('opens an unfocused tab, starts the agent and waits until it is ready', async () => {
    const launcher = await setup();
    expect(await launcher.startAgent(req())).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
    expect(call('tab.create')).toEqual({ workspace_id: 'w1', cwd: dir, focus: false });
    expect(order()).toEqual(['workspace.list', 'tab.create', 'agent.start', 'agent.wait']);
    const start = call('agent.start');
    expect(start).toMatchObject({ kind: 'codex', pane_id: 'w1:p9', args: [], timeout_ms: 300 });
    expect(start.name).toMatch(/^codex-[a-f0-9]{6}$/);
    expect(call('agent.wait')).toEqual({ target: start.name, until: ['idle', 'done', 'blocked'], timeout_ms: 300 });
  });

  it('passes resume arguments through unchanged', async () => {
    const launcher = await setup({ 'agent.wait': () => ready('claude') });
    await launcher.startAgent(req({ kind: 'claude', args: ['--resume', '11111111-1111-4111-8111-111111111111'] }));
    expect(call('agent.start')).toMatchObject({ kind: 'claude', args: ['--resume', '11111111-1111-4111-8111-111111111111'] });
  });

  it('refuses when the workspace no longer exists', async () => {
    const launcher = await setup();
    await expect(launcher.startAgent(req({ workspaceId: 'w9' }))).rejects.toMatchObject({ code: 'workspace_not_found', status: 404 });
    expect(calls('tab.create')).toHaveLength(0);
  });

  it('reuses the new workspace shell only when the directory matches and no agent is there', async () => {
    const launcher = await setup();
    await launcher.startAgent(req({ workspaceId: 'w3', rootPaneId: 'w3:p1' }));
    expect(calls('tab.create')).toHaveLength(0);
    expect(call('agent.start')).toMatchObject({ pane_id: 'w3:p1' });
    await launcher.startAgent(req({ workspaceId: 'w3', cwd: other, rootPaneId: 'w3:p1' }));
    expect(calls('tab.create')).toHaveLength(1);
    fake!.setHandler('agent.list', () => ({ type: 'agent_list', agents: [{ pane_id: 'w3:p1', workspace_id: 'w3', agent: 'claude' }] }));
    await launcher.startAgent(req({ workspaceId: 'w3', rootPaneId: 'w3:p1' }));
    expect(calls('tab.create')).toHaveLength(2);
    await launcher.startAgent(req({ workspaceId: 'w1', rootPaneId: 'w3:p1' }));
    expect(calls('tab.create')).toHaveLength(3);
  });

  it('sends the first message only after the agent reports ready', async () => {
    const launcher = await setup();
    const r = await launcher.startAgent(req({ firstMessage: '合成消息' }));
    expect(r.firstMessage).toBe('sent');
    expect(call('agent.prompt')).toEqual({ target: 'w1:p9', text: '合成消息' });
    expect(order().slice(-2)).toEqual(['agent.wait', 'agent.prompt']);
  });

  it('keeps the first message as a draft when sending it fails', async () => {
    const launcher = await setup({ 'agent.prompt': () => ({ error: { code: 'agent_blocked', message: 'x' } }) });
    expect(await launcher.startAgent(req({ firstMessage: '合成消息' }))).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'draft' });
  });

  it('keeps the first message as a draft when the agent asks a question at startup', async () => {
    const launcher = await setup({ 'agent.wait': () => ({ type: 'agent_info', agent: { agent: 'codex', agent_status: 'blocked', interactive_ready: false } }) });
    expect(await launcher.startAgent(req({ firstMessage: '合成消息' }))).toEqual({ paneId: 'w1:p9', state: 'blocked', firstMessage: 'draft' });
    expect(calls('agent.prompt')).toHaveLength(0);
    expect(calls('tab.close')).toHaveLength(0);
  });

  it('treats agent_not_ready from agent.start as a question at startup', async () => {
    const launcher = await setup({ 'agent.start': () => ({ error: { code: 'agent_not_ready', message: 'blocked' } }) });
    expect(await launcher.startAgent(req())).toEqual({ paneId: 'w1:p9', state: 'blocked', firstMessage: 'none' });
    expect(calls('agent.wait')).toHaveLength(0);
  });

  it('closes the tab it opened when the agent never becomes ready', async () => {
    const launcher = await setup({ 'agent.wait': () => ({ error: { code: 'timeout', message: 'timed out waiting for agent status' } }) });
    await expect(launcher.startAgent(req())).rejects.toMatchObject({ code: 'launch_failed', status: 502, detail: 'timeout' });
    expect(call('tab.close')).toEqual({ tab_id: 'w1:t9' });
  });

  it('closes the tab when the agent exits during startup', async () => {
    // 例如 Claude 找不到要恢复的会话：herdr 报 idle，但窗格里已经没有 agent
    const launcher = await setup({ 'agent.wait': () => ({ type: 'agent_info', agent: { agent_status: 'idle' } }) });
    await expect(launcher.startAgent(req())).rejects.toMatchObject({ code: 'launch_failed', detail: 'exited' });
    expect(call('tab.close')).toEqual({ tab_id: 'w1:t9' });
  });

  it('closes the tab when herdr refuses to start the agent', async () => {
    const launcher = await setup({ 'agent.start': () => ({ error: { code: 'pane_busy', message: 'x' } }) });
    await expect(launcher.startAgent(req())).rejects.toMatchObject({ code: 'launch_failed', detail: 'pane_busy' });
    expect(call('tab.close')).toEqual({ tab_id: 'w1:t9' });
  });

  it('never closes the new workspace shell on failure', async () => {
    const launcher = await setup({ 'agent.wait': () => ({ error: { code: 'timeout', message: 'x' } }) });
    await expect(launcher.startAgent(req({ workspaceId: 'w3', rootPaneId: 'w3:p1' }))).rejects.toMatchObject({ code: 'launch_failed' });
    expect(calls('tab.close')).toHaveLength(0);
  });

  it('reports an unknown outcome and leaves the tab when herdr stops answering', async () => {
    const launcher = await setup({ 'agent.wait': () => new Promise(() => {}) });
    await expect(launcher.startAgent(req())).rejects.toMatchObject({ code: 'launch_outcome_unknown', status: 504 });
    expect(calls('tab.close')).toHaveLength(0);
  });
});
