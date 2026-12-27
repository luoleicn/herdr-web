// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { api, ApiError } from '../../src/web/api.js';
import { handleServerMsg, screen } from '../../src/web/state.js';
import { summary } from './fixtures.js';
import type { AgentPage, ScreenSnapshot } from '../../src/shared/types.js';

afterEach(() => {
  cleanup();
  screen.value = null;
  localStorage.clear();
  vi.restoreAllMocks();
});

const paneId = 'w1:p1';
const live = () => ({ watch: vi.fn(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() });
const chat = (side = false): AgentPage => ({
  mode: 'chat', items: [{ kind: 'assistant', id: 'a', ts: null, markdown: side ? 'Side answer' : 'Main answer' }],
  before: null, end: 100, transcriptId: side ? 's' : 'm', agentId: side ? 'side-agent' : 'main-agent',
  ...(side ? { codexThread: 'side' } : {}),
});

function frames() {
  let choice = 0;
  const read = vi.spyOn(api, 'screen').mockImplementation(async (_id, viewport): Promise<ScreenSnapshot> => ({
    paneId, revision: choice + 1,
    dialog: { title: 'Choose a cache policy', detail: 'Pick one', options: [] },
    text: viewport ? (choice ? '  First\n› Second' : '› First\n  Second') : '',
    ...(viewport ? { viewport: true, frameId: 'frame-' + choice } : { dialogOnly: true }),
  }));
  const send = vi.spyOn(api, 'dialogInput').mockImplementation(async () => { choice++; return { ok: true }; });
  return { send, read };
}

describe('handling prompts in the chat', () => {
  it('operates an unparsed question inside chat, verifies each frame and never auto-submits text', async () => {
    const { send, read } = frames();
    const conn = live();
    const agent = summary({ paneId, status: 'blocked', kind: 'codex', codexThread: 'side' });
    vi.spyOn(api, 'chat').mockResolvedValue(chat(true));
    const page = render(<AgentDetail paneId={paneId} live={conn} agent={agent} />);
    await page.findByText(/› First/);
    expect(page.getByText('Side answer')).toBeTruthy();
    expect(page.queryByText('去终端视图处理')).toBeNull();
    fireEvent.click(page.getByRole('button', { name: '向下选择' }));
    await page.findByText(/› Second/);
    expect(send).toHaveBeenNthCalledWith(1, paneId, { key: 'Down' }, 'side-agent', 'frame-0');
    const input = page.getByPlaceholderText('输入文字或选项编号');
    await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
    fireEvent.input(input, { target: { value: 'sample' } });
    expect((page.getByText('回车确认') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(page.getByText('填入'));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
    expect(send).toHaveBeenNthCalledWith(2, paneId, { text: 'sample' }, 'side-agent', 'frame-1');
    expect(send).toHaveBeenCalledTimes(2);
    fireEvent.click(page.getByText('回车确认'));
    await waitFor(() => expect(send).toHaveBeenNthCalledWith(3, paneId, { key: 'Enter' }, 'side-agent', 'frame-2'));
    expect(read.mock.calls.every(([, viewport, compact]) => viewport || compact)).toBe(true);
    expect(page.getByText('对话').getAttribute('aria-pressed')).toBe('true');
    page.rerender(<AgentDetail paneId={paneId} live={conn} agent={{ ...agent, status: 'working' }} />);
    expect(page.queryByText('回车确认')).toBeNull();
    await page.findByPlaceholderText('发到侧边对话…');
  });

  it('keeps a changed prompt in chat instead of retrying or switching views without a transcript', async () => {
    const { send } = frames();
    send.mockRejectedValueOnce(new ApiError(409, 'dialog_changed'));
    const agent = summary({ paneId, status: 'blocked', chatMode: 'terminal', kind: 'agy' });
    vi.spyOn(api, 'chat').mockResolvedValue({ mode: 'terminal', reason: 'agyMissing', agentId: 'agent' });
    const page = render(<AgentDetail paneId={paneId} live={live()} agent={agent} />);
    await page.findByText(/› First/);
    fireEvent.click(page.getByText('回车确认'));
    await page.findByText('确认内容已经变了，请看清新的内容再选');
    expect(send).toHaveBeenCalledTimes(1);
    expect(page.getByText('对话').getAttribute('aria-pressed')).toBe('true');
  });

  it('offers exact yes/no shortcuts and returns to buttons when the next question is recognized', async () => {
    const { send, read } = frames();
    vi.spyOn(api, 'chat').mockResolvedValue(chat());
    const page = render(<AgentDetail paneId={paneId} live={live()} agent={summary({ paneId, status: 'blocked' })} />);
    await page.findByText(/› First/);
    expect(page.queryByText('是 (Y)')).toBeNull();
    act(() => handleServerMsg({ type: 'screen', snapshot: {
      paneId, viewport: true, frameId: 'confirm', revision: 4, text: 'Apply edit? [y/N]',
      dialog: { title: 'Review', detail: 'Apply edit?', options: [] },
    } }));
    const next = { id: 'next', title: 'Proceed?', detail: 'Example',
      options: [{ key: '1', label: 'Yes', role: 'allow' as const, labelZh: '允许' }] };
    read.mockImplementation(async (_id, viewport) => ({
      paneId, revision: 5, viewport: !!viewport, dialogOnly: !viewport, text: viewport ? 'Proceed?' : '', dialog: next,
    }));
    fireEvent.click(await page.findByText('否 (N)'));
    await page.findByText('允许');
    expect(send).toHaveBeenCalledExactlyOnceWith(paneId, { key: 'n' }, 'main-agent', 'confirm');
    expect(page.queryByText('回车确认')).toBeNull();
    expect(page.getByText('对话').getAttribute('aria-pressed')).toBe('true');
  });

  it('separates main and side drafts and restores the main draft on return', async () => {
    const get = vi.spyOn(api, 'chat').mockResolvedValue(chat());
    const page = render(<AgentDetail paneId={paneId} live={live()} agent={summary({ paneId, kind: 'codex' })} />);
    await page.findByText('Main answer');
    fireEvent.input(page.getByRole('textbox'), { target: { value: 'main draft' } });
    get.mockResolvedValue(chat(true));
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByText('Side answer');
    expect(page.getByText('侧边对话')).toBeTruthy();
    expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    fireEvent.input(page.getByRole('textbox'), { target: { value: 'side draft' } });
    get.mockResolvedValue(chat());
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByText('Main answer');
    expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('main draft');
    expect(page.queryByText('侧边对话')).toBeNull();
  });

  it('shows only review status until real input is required, then returns to main automatically', async () => {
    const conn = live();
    const agent = summary({ paneId, kind: 'codex', status: 'working', codexThread: 'review', chatMode: 'terminal' });
    const { read } = frames();
    const get = vi.spyOn(api, 'chat').mockResolvedValue({ mode: 'terminal', reason: 'codexReview', agentId: null });
    const page = render(<AgentDetail paneId={paneId} live={conn} agent={agent} />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(page.queryByRole('textbox')).toBeNull();
    expect(page.queryByText('终端')).toBeNull();
    expect(read).not.toHaveBeenCalled();
    get.mockResolvedValue({ mode: 'terminal', reason: 'codexReview', agentId: 'review-agent' });
    page.rerender(<AgentDetail paneId={paneId} live={conn} agent={{ ...agent, status: 'blocked' }} />);
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByText(/› First/);
    await waitFor(() => expect((page.getByText('回车确认') as HTMLButtonElement).disabled).toBe(false));
    get.mockResolvedValue(chat());
    page.rerender(<AgentDetail paneId={paneId} live={conn} agent={summary({ paneId, kind: 'codex' })} />);
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByText('Main answer');
    expect(page.queryByText('回车确认')).toBeNull();
  });
});
