// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { agentTargetError, api, apiFetch, ApiError, AuthError, OfflineError, POST_RETRY_DELAY_MS, launchErrorText } from '../../src/web/api.js';

function respond(status: number, body: string, contentType = 'application/json') {
  return vi.fn(async () => new Response(body, { status, headers: { 'content-type': contentType } }));
}

afterEach(() => vi.unstubAllGlobals());

describe('api client', () => {
  it('prefixes base path', async () => {
    const f = respond(200, '{"herdr":"ok","groups":[]}');
    vi.stubGlobal('fetch', f);
    await api.agents();
    expect(f.mock.calls[0]![0]).toBe('/herdr/api/agents');
    expect((f.mock.calls[0]![1] as RequestInit).credentials).toBe('same-origin');
  });

  it('encodes pane id', async () => {
    const f = respond(200, '{"mode":"chat","items":[],"before":null}');
    vi.stubGlobal('fetch', f);
    await api.chat('w1:p3');
    expect(f.mock.calls[0]![0]).toBe('/herdr/api/agents/w1%3Ap3/chat');
    await api.chat('w1:p3', { before: 1234, transcriptId: 'transcript' });
    expect(f.mock.calls[1]![0]).toBe('/herdr/api/agents/w1%3Ap3/chat?before=1234&transcriptId=transcript');
  });

  it('negotiates compact chat and dialog payloads without putting tool tokens in URLs', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return Response.json({});
    });
    await api.chat('p');
    await api.chat('p', { before: 1, transcriptId: 'test' });
    await api.screen('p', false, true);
    await api.screen('p', false);
    await api.screen('p', true);
    await api.tool('p', 'sample-token', new AbortController().signal);
    expect(calls.map((v) => v.headers.get('x-herdr-compact'))).toEqual(['1', '1', '1', null, null, null]);
    expect(calls.at(-1)!.headers.get('x-herdr-tool')).toBe('sample-token');
    expect(calls.at(-1)!.url).toBe('/herdr/api/agents/p/tool');
  });

  it('posts json', async () => {
    const f = respond(200, '{"ok":true}');
    vi.stubGlobal('fetch', f);
    await api.keys('w1:p1', ['Esc'], 'agent');
    const init = f.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(new Headers(init.headers).get('x-herdr-agent')).toBe('agent');
    expect(init.body).toBe('{"keys":["Esc"]}');
  });

  it('treats html 503 as offline', async () => {
    vi.stubGlobal('fetch', respond(503, '<!doctype html>电脑离线', 'text/html'));
    await expect(api.agents()).rejects.toBeInstanceOf(OfflineError);
  });

  it('treats html 200 as offline', async () => {
    vi.stubGlobal('fetch', respond(200, '<html></html>', 'text/html'));
    await expect(apiFetch('/me')).rejects.toBeInstanceOf(OfflineError);
  });

  it('treats network failure and html 502/504 as offline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(api.me()).rejects.toBeInstanceOf(OfflineError);
    vi.stubGlobal('fetch', respond(502, '<html>bad gateway</html>', 'text/html'));
    await expect(api.me()).rejects.toBeInstanceOf(OfflineError);
  });

  it('json 502/504 from the gateway are api errors', async () => {
    vi.stubGlobal('fetch', respond(504, '{"error":"agent_not_ready"}'));
    const e = await api.reject('w1:p1', 'x', 'agent').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('agent_not_ready');
  });

  it('keys can carry the dialog the user saw', async () => {
    const f = respond(200, '{"ok":true}');
    vi.stubGlobal('fetch', f);
    await api.keys('w1:p1', ['1'], 'agent', { id: 'fixture' });
    expect((f.mock.calls[0]![1] as RequestInit).body).toBe('{"keys":["1"],"dialog":{"id":"fixture"}}');
  });

  it('announces 401 so the app can return to login', async () => {
    vi.stubGlobal('fetch', respond(401, '{"error":"unauthorized"}'));
    const seen = vi.fn();
    window.addEventListener('herdr-web:unauthorized', seen);
    await api.prompt('w1:p1', 'x', 'agent').catch(() => undefined);
    window.removeEventListener('herdr-web:unauthorized', seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('json 503 from the gateway is an api error, not offline', async () => {
    vi.stubGlobal('fetch', respond(503, '{"error":"herdr_unavailable"}'));
    const e = await api.prompt('w1:p1', 'x', 'agent').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('herdr_unavailable');
  });

  it('401 is auth error', async () => {
    vi.stubGlobal('fetch', respond(401, '{"error":"unauthorized"}'));
    await expect(api.agents()).rejects.toBeInstanceOf(AuthError);
  });

  it('409 maps code', async () => {
    vi.stubGlobal('fetch', respond(409, '{"error":"not_agent_pane"}'));
    const e = await api.text('w1:p1', 'ls', 'agent').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(409);
    expect((e as ApiError).code).toBe('not_agent_pane');
  });

  it('maps receipt capacity and stale session messages clearly', () => {
    expect(agentTargetError(new ApiError(503, 'operation_capacity'))).toBe('操作过于频繁，请稍候再试');
    expect(agentTargetError(new ApiError(409, 'agent_changed'))).toBe('会话已变化，请重新确认当前会话');
    expect(agentTargetError(new ApiError(409, 'agent_unverified'))).toBe('暂时无法确认当前 agent，请重新确认当前会话');
  });

  it('waits a short interval before retrying an offline write with the same operation ID', async () => {
    const times: number[] = [];
    const opIds: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      times.push(Date.now());
      opIds.push(new Headers(init?.headers).get('x-herdr-operation'));
      if (times.length === 1) throw new TypeError('network blip');
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    await expect(api.prompt('w1:p1', '继续', 'agent-id')).resolves.toEqual({ ok: true });
    expect(opIds).toHaveLength(2);
    expect(opIds[0]).toBeTruthy();
    expect(opIds[1]).toBe(opIds[0]);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(POST_RETRY_DELAY_MS - 30);
  });

  it('sends launch writes with an operation id, a long timeout and one retry with the same id', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const f = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(new Response('{"paneId":"w1:p9","state":"ready","firstMessage":"none"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', f);
    expect(await api.startAgent('w1', { kind: 'codex', cwd: '/repo/p' })).toEqual({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[0]![0]).toBe('/herdr/api/launch/workspaces/w1/agents');
    const [h1, h2] = f.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get('x-herdr-operation'));
    expect(h1).toMatch(/^[a-f0-9-]{36}$/);
    expect(h2).toBe(h1);
    expect(JSON.parse((f.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ kind: 'codex', cwd: '/repo/p' });
    expect(timeout).toHaveBeenCalledWith(70_000);
    timeout.mockRestore();
  });

  it('waits before retrying a launch write, like other writes', async () => {
    const times: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      times.push(Date.now());
      if (times.length === 1) throw new TypeError('Failed to fetch');
      return new Response('{"workspaceId":"w3","rootPaneId":"w3:p1"}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    await api.createWorkspace('/repo/p', 'p');
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(POST_RETRY_DELAY_MS - 30);
  });

  it('builds launch read paths', async () => {
    const f = respond(200, '{}');
    vi.stubGlobal('fetch', f);
    await api.dirs('/repo/p q');
    await api.dirs();
    await api.sessions('w1', '导出');
    await api.workspaceLaunch('w1');
    await api.sessionDetail('a'.repeat(64));
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      '/herdr/api/launch/dirs?path=%2Frepo%2Fp%20q',
      '/herdr/api/launch/dirs',
      '/herdr/api/launch/workspaces/w1/sessions?q=%E5%AF%BC%E5%87%BA',
      '/herdr/api/launch/workspaces/w1',
      `/herdr/api/launch/sessions/${'a'.repeat(64)}`,
    ]);
  });

  it('names the remote machine in a header where the path has no pane or workspace', async () => {
    const calls: Array<{ url: string; machine: string | null }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, machine: new Headers(init.headers).get('x-herdr-machine') });
      return Response.json({});
    });
    await api.launchOptions('build-box');
    await api.dirs('/repo/p', 'build-box');
    await api.sessionDetail('a'.repeat(64), 'build-box');
    await api.createWorkspace('/repo/p', 'p', 'build-box');
    await api.launchOptions();
    await api.dirs('/repo/p', null);
    // 路径里有窗格或工作区 ID 的请求靠 ID 里的机器名，不带请求头
    await api.chat('build-box~w1:p1');
    await api.workspaceLaunch('build-box~w1');
    expect(calls).toEqual([
      { url: '/herdr/api/launch/options', machine: 'build-box' },
      { url: '/herdr/api/launch/dirs?path=%2Frepo%2Fp', machine: 'build-box' },
      { url: `/herdr/api/launch/sessions/${'a'.repeat(64)}`, machine: 'build-box' },
      { url: '/herdr/api/launch/workspaces', machine: 'build-box' },
      { url: '/herdr/api/launch/options', machine: null },
      { url: '/herdr/api/launch/dirs?path=%2Frepo%2Fp', machine: null },
      { url: '/herdr/api/agents/build-box~w1%3Ap1/chat', machine: null },
      { url: '/herdr/api/launch/workspaces/build-box~w1', machine: null },
    ]);
  });

  it('says so when the remote machine is out of reach', () => {
    expect(agentTargetError(new ApiError(503, 'machine_unavailable'))).toBe('远程机器暂时连不上，请稍后再试');
    expect(launchErrorText(new ApiError(503, 'machine_unavailable'))).toBe('远程机器暂时连不上，请稍后再试');
    expect(launchErrorText(new ApiError(404, 'machine_unknown'))).toBe('远程机器暂时连不上，请稍后再试');
  });

  it('keeps the error detail from the gateway', async () => {
    vi.stubGlobal('fetch', respond(502, '{"error":"launch_failed","detail":"timeout"}'));
    await expect(api.createWorkspace('/repo/p', 'p')).rejects.toMatchObject({ status: 502, code: 'launch_failed', detail: 'timeout' });
  });

  it('explains launch errors in Chinese', () => {
    expect(launchErrorText(new ApiError(409, 'session_dir_missing'))).toBe('这个会话的目录已经不存在，无法恢复');
    expect(launchErrorText(new ApiError(504, 'launch_outcome_unknown'))).toBe('启动结果未确认，请回首页看看是否已经建好');
    expect(launchErrorText(new ApiError(504, 'agent_outcome_unknown'))).toBe('启动结果未确认，请回首页看看是否已经建好');
    expect(launchErrorText(new ApiError(502, 'launch_failed', 'timeout'))).toBe('启动失败：agent 没有在规定时间内就绪');
    expect(launchErrorText(new ApiError(502, 'launch_failed', 'exited'))).toBe('启动失败：agent 启动后马上退出了');
    expect(launchErrorText(new ApiError(502, 'launch_failed'))).toBe('启动失败');
    expect(launchErrorText(new OfflineError('network'))).toBe('电脑离线，请稍后再试');
    expect(launchErrorText(new Error('x'))).toBe('出错了，请重试');
  });
});
