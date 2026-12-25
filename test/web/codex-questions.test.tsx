// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { CodexQuestion, ScreenSnapshot } from '../../src/shared/types.js';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { api, ApiError } from '../../src/web/api.js';
import { handleServerMsg, screen } from '../../src/web/state.js';
import { summary } from './fixtures.js';

const paneId = 'w1:p1';
const pending: CodexQuestion = { id: 'pending', current: 0, total: 2, title: '', options: [] };
const choice: CodexQuestion = { id: 'open', current: 1, total: 2, title: 'Pick a language', otherKey: '3', focused: '1', canSkip: true,
  options: [{ key: '1', label: 'English' }, { key: '2', label: '中文' }] };
const free: CodexQuestion = { id: 'write', current: 2, total: 2, title: 'Name the folder', options: [], draft: '', canSkip: true };
const frame = (question?: CodexQuestion): ScreenSnapshot => ({ paneId, text: '', question, dialogOnly: true, dialog: null, revision: 1 });
function update(question?: CodexQuestion) {
  act(() => handleServerMsg({ type: 'screen', snapshot: frame(question) }));
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); screen.value = null; });

async function open() {
  vi.spyOn(api, 'chat').mockResolvedValue({ mode: 'chat', transcriptId: 'fixture', before: null, end: 1, agentId: 'current',
    items: [{ id: 'question', ts: null, kind: 'assistant', markdown: 'History question', followUp: true }] });
  const send = vi.spyOn(api, 'question').mockResolvedValue({ ok: true });
  const read = vi.spyOn(api, 'screen');
  const live = { watch: vi.fn(), close: vi.fn(), touch: vi.fn(), resume: vi.fn() };
  const page = render(<AgentDetail paneId={paneId} live={live} agent={summary({ paneId, kind: 'codex', status: 'working' })} />);
  await page.findByText('History question');
  return { page, send, read };
}

it('opens Codex questions, navigates with the correct IDs and restores the unsent message without switching to terminal', async () => {
  const { page, send, read } = await open();
  const draft = page.getByRole('textbox');
  fireEvent.input(draft, { target: { value: 'Keep this draft' } });
  update(pending);
  expect(page.getByText('有 2 个追问')).toBeTruthy();
  read.mockResolvedValueOnce(frame(choice));
  fireEvent.click(page.getByTitle('Shift + ←'));
  await page.findByText('Pick a language');
  expect(send).toHaveBeenLastCalledWith(paneId, 'pending', { action: 'open' }, 'current');
  expect(page.getByText('1 / 2')).toBeTruthy();
  expect(page.getByText('对话').getAttribute('aria-pressed')).toBe('true');
  expect(page.queryByText('拒绝')).toBeNull();
  read.mockResolvedValueOnce(frame(free));
  fireEvent.click(page.getByRole('button', { name: '下一题' }));
  await page.findByText('Name the folder');
  expect(send).toHaveBeenLastCalledWith(paneId, 'open', { action: 'next' }, 'current');
  read.mockResolvedValueOnce(frame(choice));
  fireEvent.click(page.getByRole('button', { name: '上一题' }));
  await page.findByText('Pick a language');
  expect(send).toHaveBeenLastCalledWith(paneId, 'write', { action: 'previous' }, 'current');
  read.mockResolvedValueOnce(frame({ ...free, current: 1, total: 1 }));
  fireEvent.click(page.getByRole('button', { name: '中文' }));
  await page.findByText('Name the folder');
  expect(send).toHaveBeenLastCalledWith(paneId, 'open', { action: 'choose', key: '2' }, 'current');
  read.mockResolvedValueOnce(frame());
  fireEvent.input(page.getByPlaceholderText('输入你的回答…'), { target: { value: 'my folder' } });
  fireEvent.click(page.getByLabelText('提交回答'));
  await waitFor(() => expect(page.queryByText('Name the folder')).toBeNull());
  expect(send).toHaveBeenLastCalledWith(paneId, 'write', { action: 'answer', text: 'my folder' }, 'current');
  expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep this draft');
  expect(read.mock.calls.every(([, viewport, compact]) => !viewport && compact)).toBe(true);
});

it('keeps an updated question when an old tap fails and never submits it automatically', async () => {
  const { page, send, read } = await open();
  update(choice);
  send.mockRejectedValueOnce(new ApiError(409, 'dialog_changed'));
  read.mockResolvedValueOnce(frame(free));
  fireEvent.click(page.getByText('跳过'));
  await page.findByText('Name the folder');
  expect(send).toHaveBeenCalledExactlyOnceWith(paneId, 'open', { action: 'skip' }, 'current');
  expect(page.queryByText('Pick a language')).toBeNull();
});
