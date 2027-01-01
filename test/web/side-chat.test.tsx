// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { api, ApiError } from '../../src/web/api.js';
import { screen } from '../../src/web/state.js';
import type { AgentStatus, SideEntry, SideQuestions } from '../../src/shared/types.js';
import { summary } from './fixtures.js';

const paneId = 'w1:p1';
beforeEach(() => { Element.prototype.scrollIntoView ??= () => undefined; });
afterEach(() => {
  cleanup();
  localStorage.clear();
  screen.value = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const A: SideEntry = { question: 'What is this?', answer: 'A **test**' };
const body = (entries: SideEntry[], p: object = {}): SideQuestions => ({ version: JSON.stringify([entries, p]), entries, answering: false, ...p });

async function open(first: SideQuestions, status: AgentStatus = 'idle', kind = 'claude') {
  const live = { watch: vi.fn(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() };
  const agent = summary({ paneId, kind, status });
  vi.spyOn(api, 'chat').mockResolvedValue({
    mode: 'chat', items: [{ id: 'msg', kind: 'user', ts: null, text: 'fixture text' }], agentId: 'agent', before: null, end: 100, transcriptId: 'fixture',
  });
  const prompt = vi.spyOn(api, 'prompt').mockResolvedValue({ ok: true });
  const ask = vi.spyOn(api, 'askSide').mockResolvedValue({ ok: true });
  const leave = vi.spyOn(api, 'leaveSideQuestion').mockResolvedValue({ ok: true });
  const list = vi.spyOn(api, 'sideQuestions').mockResolvedValue(first);
  const page = render(<AgentDetail paneId={paneId} live={live} agent={agent} />);
  await page.findByText('fixture text');
  const show = (next: AgentStatus) => page.rerender(<AgentDetail paneId={paneId} live={live} agent={{ ...agent, status: next }} />);
  const sheet = () => page.queryByRole('dialog', { name: '侧边对话' });
  function menu() {
    vi.useFakeTimers();
    const box = page.container.querySelector<HTMLElement>('.msgs')!;
    const touch = (type: string, touches: object[]) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: touches });
      fireEvent(box, event);
    };
    touch('touchstart', [{ identifier: 1, clientX: 50, clientY: 130 }]);
    act(() => vi.advanceTimersByTime(500));
    touch('touchend', []);
    vi.useRealTimers();
  }
  async function enter() {
    menu();
    fireEvent.click(page.getByRole('button', { name: '侧边对话' }));
    await waitFor(() => expect(sheet()).toBeTruthy());
  }
  const box = () => (sheet() ?? page.container).querySelector('textarea')!;
  function send(text: string) {
    fireEvent.input(box(), { target: { value: text } });
    fireEvent.click((sheet() ?? page.container).querySelector<HTMLButtonElement>('button.send')!);
  }
  return { page, prompt, ask, leave, list, menu, enter, send, sheet, box, show };
}

describe('Claude side chat on the phone', () => {
  it('opens from the hold menu while Claude works, renders recorded Markdown and stops reading once answered', async () => {
    const { page, enter, list, sheet } = await open(body([A]), 'working');
    await enter();
    await page.findByText('What is this?');
    expect(sheet()!.querySelector('.ai strong')!.textContent).toBe('test');
    expect(list).toHaveBeenCalledExactlyOnceWith(paneId, 'agent', undefined);
    await new Promise((r) => setTimeout(r, 1700));
    expect(list).toHaveBeenCalledTimes(1);
    fireEvent.click(page.getByRole('button', { name: '关闭侧边对话' }));
    expect(sheet()).toBeNull();
    expect(page.getByText('fixture text')).toBeTruthy();
  });

  it('sends a follow-up, waits for the answer, and can start a new side chat', async () => {
    const { page, enter, send, ask, list, prompt, sheet, box } = await open(body([A]));
    await enter();
    await page.findByText('What is this?');
    const asking: SideEntry = { question: 'And now?', answer: null, live: true };
    list.mockResolvedValue(body([A, asking], { answering: true }));
    send('And now?');
    await page.findByText('正在回答…');
    expect(ask).toHaveBeenCalledExactlyOnceWith(paneId, 'And now?', 'agent', false);
    expect(box().disabled || sheet()!.querySelector<HTMLButtonElement>('button.send')?.disabled).toBeTruthy();
    list.mockResolvedValue(body([A, { question: 'And now?', answer: 'Plain **text**', live: true }]));
    await page.findByText('Plain **text**', undefined, { timeout: 3000 });
    expect(page.queryByText('正在回答…')).toBeNull();
    fireEvent.click(page.getByRole('button', { name: '新开' }));
    expect(page.queryByText('And now?')).toBeNull();
    list.mockResolvedValue(body([{ question: 'Fresh?', answer: 'Yes' }]));
    send('Fresh?');
    await page.findByText('Yes');
    expect(ask).toHaveBeenLastCalledWith(paneId, 'Fresh?', 'agent', true);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('explains a refusal and keeps the text', async () => {
    const { page, enter, send, ask, box } = await open(body([]));
    await enter();
    await page.findByText(/想到什么可以在这里问/);
    ask.mockRejectedValue(new ApiError(409, 'side_main_draft'));
    send('Hello?');
    await page.findByText('电脑上的输入框里有还没发出的文字，没有发送');
    expect(box().value).toBe('Hello?');
  });

  it('routes a typed /btw to the side chat, and only for Claude', async () => {
    const claude = await open(body([A]));
    claude.send('/btw What is this?');
    await waitFor(() => expect(claude.sheet()).toBeTruthy());
    expect(claude.ask).toHaveBeenCalledExactlyOnceWith(paneId, 'What is this?', 'agent');
    expect(claude.prompt).not.toHaveBeenCalled();
    cleanup();
    const codex = await open(body([]), 'idle', 'codex');
    codex.send('/btw What is this?');
    await waitFor(() => expect(codex.prompt).toHaveBeenCalled());
    expect(codex.sheet()).toBeNull();
  });

  it('says when only part of an answer is readable and reloads it after the main turn', async () => {
    const { page, enter, list, show } = await open(body([{ ...A, live: true }], { cut: true }), 'working');
    await enter();
    await page.findByText(/这里只有一部分/);
    list.mockResolvedValue(body([A]));
    show('idle');
    await waitFor(() => expect(page.queryByText(/这里只有一部分/)).toBeNull(), { timeout: 2000 });
  });

  it('points to an approval in the main chat, and closes an overlay only after its answer', async () => {
    const { page, enter, show, leave, sheet } = await open(body([A], { overlay: true }));
    await enter();
    await page.findByText('What is this?');
    show('blocked');
    fireEvent.click(await page.findByText('主对话在等你确认 · 去处理'));
    expect(sheet()).toBeNull();
    expect(leave).toHaveBeenCalledExactlyOnceWith(paneId, 'agent');
  });

  it('stops the main chat even if a side chat has the keyboard', async () => {
    const { page } = await open(body([]), 'working');
    const interrupt = vi.spyOn(api, 'interrupt').mockResolvedValue({ ok: true });
    const keys = vi.spyOn(api, 'keys').mockResolvedValue({ ok: true });
    fireEvent.click(page.getByRole('button', { name: /中断/ }));
    await waitFor(() => expect(interrupt).toHaveBeenCalledExactlyOnceWith(paneId, 'agent'));
    expect(keys).not.toHaveBeenCalled();
  });
});
