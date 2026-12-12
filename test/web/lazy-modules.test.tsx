// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app.js';
import { stopLive } from '../../src/web/state.js';
import { loadDetail, loadKatex } from '../../src/web/lazy-modules.js';
import { loadMath, renderMath } from '../../src/web/math.js';

vi.mock('../../src/web/lazy-modules.js', () => ({ loadDetail: vi.fn(), loadKatex: vi.fn() }));

afterEach(async () => {
  await act(async () => { cleanup(); });
  stopLive();
  history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each(['retry', 'navigate'])('recovers from a detail import failure on %s', async (action) => {
  vi.stubGlobal('WebSocket', class { close() {} });
  vi.stubGlobal('fetch', async () => Response.json({ authenticated: true, displayName: 'demo' }));
  vi.mocked(loadDetail).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ AgentDetail: () => <div>loaded</div> });
  history.replaceState(null, '', '#/agent/a');
  const page = render(<App />);
  const retry = await page.findByText('加载失败，点此重试');
  if (action === 'retry') fireEvent.click(retry);
  else {
    fireEvent.click(page.getByText('返回'));
    await page.findByText('Agents');
    location.hash = '#/agent/b';
  }
  expect(await page.findByText('loaded')).toBeTruthy();
  expect(loadDetail).toHaveBeenCalledTimes(2);
});

it('shares a failed math load and retries after cooldown, then when connectivity returns', async () => {
  vi.useFakeTimers();
  vi.mocked(loadKatex).mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ renderToString: () => 'rendered' } as never);
  const token = { type: 'chatMath', raw: '$x$', tex: 'x', display: false };
  expect(renderMath(token)).toBe('$x$');
  await Promise.all([loadMath(), loadMath()]);
  await vi.advanceTimersByTimeAsync(29_999);
  await loadMath();
  expect(loadKatex).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await loadMath();
  expect(loadKatex).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event('online'));
  await loadMath();
  expect(loadKatex).toHaveBeenCalledTimes(3);
  expect(renderMath(token)).toBe('rendered');
});
