// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { App } from '../../src/web/app.js';
import { stopLive } from '../../src/web/state.js';

afterEach(() => {
  cleanup();
  stopLive();
  sessionStorage.clear();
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
  fireEvent.click(await findByRole('button', { name: '账户' }));
  fireEvent.click(await findByRole('button', { name: '退出登录' }));
  const retry = await findByRole('button', { name: '退出未确认，点此重试' });
  expect(queryByRole('button', { name: '账户' })).toBeNull();
  fireEvent.click(retry);
  await findByRole('heading', { name: 'herdr' });
  expect(attempts).toBe(2);
});
