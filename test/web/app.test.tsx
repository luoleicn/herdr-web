// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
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
  const retry = await findByRole('button', { name: '退出未确认，点此重试' });
  expect(queryByRole('button', { name: '设置' })).toBeNull();
  fireEvent.click(retry);
  await findByRole('heading', { name: 'herdr' });
  expect(attempts).toBe(2);
});

it('forgets unsent drafts on this phone when you sign out', async () => {
  class Socket {
    readyState = 0;
    close() {}
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const body = url.endsWith('/me') ? { authenticated: true, displayName: 'Fixture' } : { ok: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }));
  saveDraft('w1:p1', '合成草稿');
  const { findByRole } = render(<App />);
  fireEvent.click(await findByRole('button', { name: '设置' }));
  fireEvent.click(await findByRole('button', { name: '退出登录' }));
  await findByRole('heading', { name: 'herdr' });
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
