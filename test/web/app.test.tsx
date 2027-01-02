// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { App } from '../../src/web/app.js';
import { stopLive } from '../../src/web/state.js';
import { loadDraft, saveDraft } from '../../src/web/drafts.js';

afterEach(async () => {
  await act(async () => { cleanup(); });
  stopLive();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('keeps control locked after a failed logout and offers a retry', async () => {
  class Socket {
    readyState = 0;
    close() {}
  }
  vi.stubGlobal('WebSocket', Socket);
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/logout') && ++attempts === 1) throw new TypeError('synthetic offline');
    const body = url.endsWith('/me') ? { authenticated: true, displayName: 'Fixture' } : { ok: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }));
  const { findByRole, queryByRole } = render(<App />);
  fireEvent.click(await findByRole('button', { name: '设置' }));
  fireEvent.click(await findByRole('button', { name: '退出登录' }));
  expect(attempts).toBe(0);
  fireEvent.click(await findByRole('button', { name: '确认退出' }));
  const retry = await findByRole('button', { name: '退出未确认，点此重试' });
  expect(queryByRole('button', { name: '设置' })).toBeNull();
  fireEvent.click(retry);
  await findByRole('heading', { name: 'herdr' });
  expect(attempts).toBe(2);
});

it('keeps drafts and the live connection until sign-out is confirmed', async () => {
  const { sockets, answer } = stubStartup();
  saveDraft('w1:p1', '合成草稿');
  const { findByRole } = render(<App />);
  answer(true);
  fireEvent.click(await findByRole('button', { name: '设置' }));
  fireEvent.click(await findByRole('button', { name: '退出登录' }));
  fireEvent.click(await findByRole('button', { name: '取消' }));
  expect(loadDraft('w1:p1')).toBe('合成草稿');
  expect(sockets).toEqual([expect.objectContaining({ closed: false })]);
  expect(sessionStorage.getItem('herdr-web:logout-pending')).toBeNull();
  const logouts = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/logout'));
  expect(logouts()).toHaveLength(0);
  fireEvent.click(await findByRole('button', { name: '退出登录' }));
  fireEvent.click(await findByRole('button', { name: '确认退出' }));
  await findByRole('heading', { name: 'herdr' });
  expect(logouts()).toHaveLength(1);
  expect(sockets[0]!.closed).toBe(true);
  expect(loadDraft('w1:p1')).toBe('');
});

it('does not open a zombie WebSocket after 401 unauthorized before /me finishes', async () => {
  let sockets = 0;
  let resolveSecondMe!: (res: Response) => void;
  class Socket {
    readyState = 1;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() { sockets++; }
    close() { this.readyState = 3; }
  }
  vi.stubGlobal('WebSocket', Socket);
  let meCalls = 0;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.endsWith('/me')) {
      meCalls++;
      if (meCalls === 1) {
        return Promise.resolve(new Response(JSON.stringify({ authenticated: true, displayName: 'Fixture' }), {
          headers: { 'content-type': 'application/json' },
        }));
      }
      return new Promise<Response>((r) => { resolveSecondMe = r; });
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }));
  }));
  const { findByRole } = render(<App />);
  await findByRole('button', { name: '设置' });
  expect(sockets).toBe(1);
  await act(async () => {
    window.dispatchEvent(new Event('herdr-web:unauthorized'));
  });
  expect(sockets).toBe(1);
  resolveSecondMe(new Response(JSON.stringify({ authenticated: false, displayName: 'Fixture' }), {
    headers: { 'content-type': 'application/json' },
  }));
  await findByRole('heading', { name: 'herdr' });
  expect(sockets).toBe(1);
});

/** 记录建立过的连接；/me 的回复由测试决定何时返回。 */
function stubStartup() {
  const sockets: Array<{ closed: boolean }> = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 0;
    closed = false;
    constructor() { sockets.push(this); }
    close() { this.closed = true; }
  });
  let answer!: (authenticated: boolean) => void;
  let fail!: () => void;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (!url.endsWith('/me')) return Promise.resolve(Response.json({ ok: true }));
    return new Promise<Response>((resolve, reject) => {
      answer = (authenticated) => resolve(Response.json({ authenticated, displayName: 'Fixture' }));
      fail = () => reject(new TypeError('synthetic offline'));
    });
  }));
  return { sockets, answer: (ok: boolean) => answer(ok), fail: () => fail() };
}

/** 关掉页面。真实浏览器会一并断开连接，测试里共用模块状态，要自己断开。 */
function closePage(page: { unmount(): void }) {
  page.unmount();
  stopLive();
}

async function signInOnce() {
  const { answer } = stubStartup();
  const page = render(<App />);
  answer(true);
  await page.findByRole('button', { name: '设置' });
  return page;
}

it('connects live updates without waiting for /me on a phone that was signed in', async () => {
  closePage(await signInOnce());
  const { sockets, answer } = stubStartup();
  const page = render(<App />);
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(page.queryByRole('button', { name: '设置' })).toBeNull();
  answer(true);
  await page.findByRole('button', { name: '设置' });
  expect(sockets).toEqual([expect.objectContaining({ closed: false })]);
});

it('waits for /me before connecting on a phone that has not signed in', async () => {
  const { sockets, answer } = stubStartup();
  const page = render(<App />);
  await act(async () => {});
  expect(sockets).toHaveLength(0);
  answer(false);
  await page.findByRole('heading', { name: 'herdr' });
  expect(sockets).toHaveLength(0);
});

it('drops the early connection and stops connecting early once the session has ended', async () => {
  closePage(await signInOnce());
  const expired = stubStartup();
  const page = render(<App />);
  await waitFor(() => expect(expired.sockets).toHaveLength(1));
  expired.answer(false);
  await page.findByRole('heading', { name: 'herdr' });
  await waitFor(() => expect(expired.sockets[0]!.closed).toBe(true));
  expect(expired.sockets).toHaveLength(1);
  closePage(page);
  const next = stubStartup();
  render(<App />);
  await act(async () => {});
  expect(next.sockets).toHaveLength(0);
});

it('drops the early connection when /me cannot reach the computer', async () => {
  closePage(await signInOnce());
  const { sockets, fail } = stubStartup();
  render(<App />);
  await waitFor(() => expect(sockets).toHaveLength(1));
  await act(async () => { fail(); });
  await waitFor(() => expect(sockets[0]!.closed).toBe(true));
});

it('does not connect early after signing out', async () => {
  const page = await signInOnce();
  fireEvent.click(await page.findByRole('button', { name: '设置' }));
  fireEvent.click(await page.findByRole('button', { name: '退出登录' }));
  fireEvent.click(await page.findByRole('button', { name: '确认退出' }));
  await page.findByRole('heading', { name: 'herdr' });
  closePage(page);
  const { sockets } = stubStartup();
  render(<App />);
  await act(async () => {});
  expect(sockets).toHaveLength(0);
});
