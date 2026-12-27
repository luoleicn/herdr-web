// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../src/web/app.js';
import { stopLive } from '../../src/web/state.js';
import { loadDetail, loadKatex } from '../../src/web/lazy-modules.js';
import { loadMath, renderMath } from '../../src/web/math.js';
import { snapshot } from './fixtures.js';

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

const ME = { authenticated: true, displayName: 'demo' };
const chatPage = (text: string) => ({
  mode: 'chat', items: [{ kind: 'assistant', id: text, ts: null, markdown: text }],
  before: null, end: 1, transcriptId: 'fixture', agentId: 'agent',
});

it('downloads the chat page code in the background once the list is showing', async () => {
  let socket!: { onmessage?: (ev: { data: string }) => void };
  vi.stubGlobal('WebSocket', class { constructor() { socket = this; } close() {} });
  vi.stubGlobal('fetch', async () => Response.json(ME));
  vi.mocked(loadDetail).mockResolvedValue({ AgentDetail: () => <div>loaded</div> });
  const page = render(<App />);
  await page.findByText('Agents');
  expect(loadDetail).not.toHaveBeenCalled();
  await act(async () => { socket.onmessage!({ data: JSON.stringify({ type: 'agents', snapshot: snapshot() }) }); });
  await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(1), { timeout: 3000 });
  expect(page.queryByText('loaded')).toBeNull();
});

it('requests the conversation while its code is still downloading, and only once', async () => {
  vi.stubGlobal('WebSocket', class { close() {} });
  let chats = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/chat')) return Response.json(ME);
    chats++;
    return Response.json(chatPage('合成回复'));
  });
  let finish!: () => void;
  const downloaded = new Promise<void>((resolve) => { finish = resolve; });
  vi.mocked(loadDetail).mockImplementation(async () => {
    await downloaded;
    return import('../../src/web/pages/AgentDetail.js');
  });
  history.replaceState(null, '', '#/agent/a');
  const page = render(<App />);
  await waitFor(() => expect(chats).toBe(1));
  expect(page.queryByText('合成回复')).toBeNull();
  finish();
  await page.findByText('合成回复');
  expect(chats).toBe(1);
});

it('asks for the conversation again when its code needed a retry', async () => {
  vi.stubGlobal('WebSocket', class { close() {} });
  let chats = 0;
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(url.includes('/chat') ? chatPage(`第 ${++chats} 次回复`) : ME));
  vi.mocked(loadDetail).mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(() => import('../../src/web/pages/AgentDetail.js'));
  history.replaceState(null, '', '#/agent/a');
  const page = render(<App />);
  fireEvent.click(await page.findByText('加载失败，点此重试'));
  await page.findByText('第 2 次回复');
  expect(chats).toBe(2);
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
