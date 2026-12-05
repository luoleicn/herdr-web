// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { api, apiFetch, ApiError, AuthError, OfflineError } from '../../src/web/api.js';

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
    await api.keys('w1:p1', ['1'], 'agent', { title: 'T', detail: 'D' });
    expect((f.mock.calls[0]![1] as RequestInit).body).toBe('{"keys":["1"],"dialog":{"title":"T","detail":"D"}}');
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
});
