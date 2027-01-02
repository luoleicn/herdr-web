// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { api, ApiError, OfflineError } from '../../src/web/api.js';
import { handleServerMsg, screen } from '../../src/web/state.js';
import type { AgentStatus, UsageSnapshot } from '../../src/shared/types.js';
import { summary } from './fixtures.js';

const paneId = 'w1:p1';
afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  localStorage.clear();
  screen.value = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const usage: UsageSnapshot = {
  groups: [
    { label: 'Model A', fiveHour: { remaining: 85, resetsAt: 2_000_000_000_000 }, weekly: { remaining: 0, resetsAt: null } },
    { label: 'Model B', weekly: { remaining: 33, resetsAt: null } },
  ],
  updatedAt: 1_900_000_000_000,
};

async function open(kind: string, status: AgentStatus = 'idle') {
  const live = { watch: vi.fn(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() };
  const agent = summary({ paneId, kind, status });
  const chat = vi.spyOn(api, 'chat').mockResolvedValue({
    mode: 'chat', items: [{ id: 'msg', kind: 'user', ts: null, text: 'fixture text' }],
    agentId: 'agent', before: null, end: 100, transcriptId: 'fixture',
  });
  const prompt = vi.spyOn(api, 'prompt').mockResolvedValue({ ok: true });
  const query = vi.spyOn(api, 'usage').mockResolvedValue(usage);
  const page = render(<AgentDetail paneId={paneId} live={live} agent={agent} />);
  const message = await page.findByText('fixture text');
  const box = page.container.querySelector<HTMLElement>('.msgs')!;
  return { page, box, message, prompt, query, chat, live, agent };
}

const finger = { identifier: 1, clientX: 50, clientY: 130 };
function touch(el: HTMLElement, type: string, touches: object[] = [finger]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  fireEvent(el, event);
  return event;
}
function hold(el: HTMLElement) {
  vi.useFakeTimers();
  touch(el, 'touchstart');
  act(() => vi.advanceTimersByTime(500));
  const up = touch(el, 'touchend', []);
  vi.useRealTimers();
  return up;
}

describe('mobile chat actions', () => {
  it.each([['claude', 'Claude Code'], ['codex', 'Codex'], ['agy', 'Antigravity CLI']])(
    'uses one model button for the %s icon and name, with no eager query',
    async (kind, label) => {
      const models = vi.spyOn(api, 'models').mockResolvedValue({ models: [], current: null, scope: 'default' });
      const { page, prompt } = await open(kind);
      const logo = page.container.querySelector<HTMLImageElement>('.dh .ic img')!;
      expect(logo.alt).toBe(label);
      expect(logo.closest('button')).toBe(page.container.querySelector('.model-trigger'));
      expect(page.container.querySelectorAll('.dh .ic')).toHaveLength(1);
      expect(models).not.toHaveBeenCalled();
      fireEvent.click(logo);
      await page.findByRole('dialog', { name: '模型与 effort' });
      expect(models).toHaveBeenCalledExactlyOnceWith(paneId, 'agent');
      expect(prompt).not.toHaveBeenCalled();
    },
  );

  it('offers the same actions from the header and a long press without fetching model or usage data', async () => {
    const models = vi.spyOn(api, 'models');
    const { page, box, prompt, query } = await open('codex', 'working');
    const more = page.getByRole('button', { name: '对话快捷操作' });
    const items = () => [...page.getByRole('dialog', { name: '对话快捷操作' }).querySelectorAll('button')]
      .map((b) => [b.textContent, b.disabled]);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const headerActions = items();
    expect(headerActions).toEqual([['新建对话', true], ['侧边对话', false], ['模型与 effort', false], ['使用额度', false]]);
    fireEvent.click(page.getByRole('dialog'));
    expect(more.getAttribute('aria-expanded')).toBe('false');
    hold(box);
    expect(items()).toEqual(headerActions);
    expect(models).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('opens the model panel directly from the agent name and leaves a draft and running task alone', async () => {
    const models = vi.spyOn(api, 'models').mockResolvedValue({
      models: [{ id: 'm1', label: 'Model A', efforts: ['low'] }], current: null, scope: 'default',
    });
    const change = vi.spyOn(api, 'switchModel');
    const { page, query, prompt } = await open('claude', 'working');
    const input = page.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: 'unsent draft' } });
    const name = page.getByRole('button', { name: 'Claude 模型与 effort' });
    expect(models).not.toHaveBeenCalled();
    fireEvent.click(name);
    await page.findByRole('radio', { name: 'Model A' });
    expect(models).toHaveBeenCalledExactlyOnceWith(paneId, 'agent');
    expect(page.getByRole('dialog', { name: '模型与 effort' })).toBeTruthy();
    expect(name.getAttribute('aria-expanded')).toBe('true');
    expect((page.getByText('任务结束后才能切换') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(page.getByRole('button', { name: '关闭' }));
    expect(name.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('unsent draft');
    expect(change).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('closes the menu for approvals and keeps actions out of the terminal', async () => {
    const { page, agent, live, box } = await open('claude');
    const models = vi.spyOn(api, 'models');
    vi.spyOn(api, 'screen').mockResolvedValue({ paneId, revision: 1, text: 'fixture', dialog: null });
    const more = () => page.queryByRole('button', { name: '对话快捷操作' });
    const name = () => page.queryByRole('button', { name: 'Claude 模型与 effort' });
    fireEvent.click(more()!);
    expect(page.getByRole('dialog')).toBeTruthy();
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={{ ...agent, status: 'blocked' }} />);
    expect(more()).toBeNull();
    expect(name()).toBeNull();
    fireEvent.click(page.container.querySelector('.dh .ic img')!);
    hold(box);
    expect(page.queryByRole('dialog')).toBeNull();
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={agent} />);
    expect(more()).toBeTruthy();
    expect(page.queryByRole('dialog')).toBeNull();
    fireEvent.click(page.getByRole('button', { name: '终端' }));
    expect(more()).toBeNull();
    expect(name()).toBeNull();
    fireEvent.click(page.container.querySelector('.dh .ic img')!);
    expect(models).not.toHaveBeenCalled();
    expect(page.queryByRole('dialog')).toBeNull();
  });

  it('prevents iOS selecting nearby text before the timer, without blocking touch scrolling', async () => {
    const { box, message, page, agent, live } = await open('codex');
    vi.useFakeTimers();
    expect(touch(box, 'touchstart').defaultPrevented).toBe(false);
    expect(box.hasAttribute('data-blank-press')).toBe(true);
    const select = () => fireEvent(message, new Event('selectstart', { bubbles: true, cancelable: true }));
    expect(select()).toBe(false);
    expect(fireEvent.contextMenu(message)).toBe(false);
    const selection = window.getSelection()!;
    selection.selectAllChildren(message);
    fireEvent(document, new Event('selectionchange'));
    expect(selection.isCollapsed).toBe(true);
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={{ ...agent, status: 'working' }} />);
    act(() => vi.advanceTimersByTime(500));
    expect(page.getByRole('dialog')).toBeTruthy();
    touch(box, 'touchend', []);
    expect(box.hasAttribute('data-blank-press')).toBe(false);
    expect(select()).toBe(true);
    expect(fireEvent.contextMenu(message)).toBe(true);
    fireEvent.click(page.getByRole('dialog'));
    selection.selectAllChildren(message);
    fireEvent(document, new Event('selectionchange'));
    expect(selection.toString()).toBe('fixture text');
  });

  it('leaves an existing selection and its handles alone', async () => {
    const { page, box, message } = await open('claude');
    const selection = window.getSelection()!;
    selection.selectAllChildren(message);
    expect(hold(box).defaultPrevented).toBe(false);
    expect(page.queryByRole('dialog')).toBeNull();
    expect(selection.toString()).toBe('fixture text');
  });

  it('distinguishes a wide paragraph’s trailing blank space from its actual text', async () => {
    const { page, box } = await open('agy');
    const reply = document.createElement('div');
    reply.className = 'ai';
    reply.innerHTML = '<p>Example</p>';
    box.appendChild(reply);
    const paragraph = reply.querySelector('p')!;
    const caret = document.createRange();
    caret.setStart(paragraph.firstChild!, 7);
    const position = Object.getOwnPropertyDescriptor(document, 'caretRangeFromPoint');
    const rects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    let left = 44;
    try {
      Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, value: () => caret });
      Object.defineProperty(Range.prototype, 'getClientRects', {
        configurable: true, value: () => [{ left, right: left + 10, top: 120, bottom: 138 }],
      });
      expect(hold(paragraph).defaultPrevented).toBe(false);
      expect(page.queryByRole('dialog')).toBeNull();
      left = 10;
      expect(hold(paragraph).defaultPrevented).toBe(true);
      expect(page.getByRole('dialog')).toBeTruthy();
    } finally {
      if (position) Object.defineProperty(document, 'caretRangeFromPoint', position);
      else Reflect.deleteProperty(document, 'caretRangeFromPoint');
      if (rects) Object.defineProperty(Range.prototype, 'getClientRects', rects);
      else Reflect.deleteProperty(Range.prototype, 'getClientRects');
    }
  });

  it('opens from a tool row, which fills the whole width, but not from its expanded details', async () => {
    const { page, box } = await open('codex');
    const row = document.createElement('div');
    row.className = 'tool open';
    row.innerHTML = '<button class="tool-head"><span class="tool-sum">npm test</span></button><div class="tool-body"><pre>output</pre></div>';
    box.appendChild(row);
    expect(hold(row.querySelector('pre')!).defaultPrevented).toBe(false);
    expect(page.queryByRole('dialog')).toBeNull();
    // 抬手时拦下点击，免得同时把这一行展开
    expect(hold(row.querySelector('.tool-sum')!).defaultPrevented).toBe(true);
    expect(page.getByRole('button', { name: '侧边对话' })).toBeTruthy();
  });

  it('ignores message text, scroll, motion, cancellation, multi-touch and short taps', async () => {
    const { page, box, message, query } = await open('claude');
    expect(hold(message).defaultPrevented).toBe(false);
    expect(page.queryByRole('dialog')).toBeNull();
    vi.useFakeTimers();
    for (const interrupt of [
      () => touch(box, 'touchmove', [{ ...finger, clientX: 65 }]),
      () => touch(box, 'touchcancel', []),
      () => touch(box, 'touchstart', [finger, { ...finger, identifier: 2 }]),
      () => touch(box, 'touchend', []),
      () => fireEvent.scroll(box),
    ]) {
      touch(box, 'touchstart');
      act(() => vi.advanceTimersByTime(499));
      expect(page.queryByRole('dialog')).toBeNull();
      interrupt();
      expect(box.hasAttribute('data-blank-press')).toBe(false);
      act(() => vi.advanceTimersByTime(1));
      expect(page.queryByRole('dialog')).toBeNull();
    }
    vi.useRealTimers();
    expect(hold(box).defaultPrevented).toBe(true);
    fireEvent.click(page.getByRole('dialog'));
    expect(page.queryByRole('dialog')).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([['codex', '/new'], ['agy', '/clear'], ['claude', '/clear']])('starts a new %s chat in the same pane without sending or discarding a draft', async (kind, command) => {
    const { page, box, prompt, query, chat, live, agent } = await open(kind);
    fireEvent.input(page.getByRole('textbox'), { target: { value: 'unsent draft' } });
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '新建对话' }));
    await page.findByText('重新查看当前对话');
    expect(prompt).toHaveBeenCalledExactlyOnceWith(paneId, command, 'agent');
    expect(query).not.toHaveBeenCalled();
    expect(page.queryByText('fixture text')).toBeNull();
    expect(page.queryByRole('dialog')).toBeNull();
    expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('unsent draft');
    chat.mockResolvedValue({ mode: 'terminal', agentId: 'next', reason: 'noConversation' });
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={{ ...agent, chatMode: 'terminal' }} />);
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await waitFor(() => {
      expect(page.getByText('还没有对话，发出第一条消息后显示')).toBeTruthy();
      expect((page.getByRole('button', { name: '添加图片或文件' }) as HTMLButtonElement).disabled).toBe(false);
    });
    hold(page.container.querySelector('.msgs')!);
    expect(page.getByRole('dialog')).toBeTruthy();
    if (kind === 'codex') {
      expect((page.getByRole('button', { name: '侧边对话' }) as HTMLButtonElement).disabled).toBe(true);
      expect(page.getByText('请先在主对话发一条消息')).toBeTruthy();
    }
  });

  it('switches both ways while Codex is working, preserving drafts and staying in Chat', async () => {
    const { page, box, chat, prompt } = await open('codex', 'working');
    const change = vi.spyOn(api, 'switchCodexChat').mockResolvedValue({ ok: true });
    const keys = vi.spyOn(api, 'keys');
    const original = await chat.mock.results[0]!.value;
    const menu = () => page.getByRole('dialog').querySelectorAll('button');
    fireEvent.input(page.getByRole('textbox'), { target: { value: 'main draft' } });
    hold(box);
    expect([...menu()].map((b) => b.textContent)).toEqual(['新建对话', '侧边对话', '模型与 effort', '使用额度']);
    expect(menu()[0]!.disabled).toBe(true);
    expect(menu()[1]!.disabled).toBe(false);
    chat.mockResolvedValue({ mode: 'chat', items: [], before: null, end: 50, transcriptId: 'side', codexThread: 'side', agentId: 'side-agent' });
    fireEvent.click(menu()[1]!);
    await page.findByPlaceholderText('发到侧边对话…');
    expect(change).toHaveBeenCalledExactlyOnceWith(paneId, 'side', 'agent');
    expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    expect(page.queryByRole('button', { name: 'Codex 模型与 effort' })).toBeNull();
    expect(page.container.querySelector('.detail-agent .ic img')?.getAttribute('alt')).toBe('Codex');
    fireEvent.input(page.getByRole('textbox'), { target: { value: 'side draft' } });
    hold(page.container.querySelector('.msgs')!);
    expect(menu()).toHaveLength(2);
    expect(menu()[0]!.disabled).toBe(false);
    expect([...menu()].map((b) => b.textContent)).toEqual(['返回主对话', '使用额度']);
    chat.mockResolvedValue(original);
    fireEvent.click(menu()[0]!);
    await page.findByText('fixture text');
    expect(change).toHaveBeenNthCalledWith(2, paneId, 'main', 'side-agent');
    expect(page.getByText('对话').getAttribute('aria-pressed')).toBe('true');
    expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('main draft');
    expect(prompt).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it('keeps the side chat and shows the gateway refusal without falling back to raw keys', async () => {
    const { page, chat } = await open('codex');
    const change = vi.spyOn(api, 'switchCodexChat').mockRejectedValue(new ApiError(409, 'side_return_unavailable'));
    const keys = vi.spyOn(api, 'keys');
    chat.mockResolvedValue({ mode: 'chat', items: [], before: null, end: 52, transcriptId: 'side', codexThread: 'side', agentId: 'side-agent' });
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByPlaceholderText('发到侧边对话…');
    hold(page.container.querySelector('.msgs')!);
    fireEvent.click(page.getByRole('button', { name: '返回主对话' }));
    await page.findByText(/暂时无法确认侧边对话的切换状态/);
    expect(page.getByPlaceholderText('发到侧边对话…')).toBeTruthy();
    expect(change).toHaveBeenCalledTimes(1);
    expect(keys).not.toHaveBeenCalled();
  });

  it('protects a pending attachment from being lost when switching the composer', async () => {
    vi.spyOn(api, 'upload').mockResolvedValue({ id: 'example', name: 'note.txt' });
    const { page, box } = await open('codex');
    const file = new File(['fixture'], 'note.txt', { type: 'text/plain' });
    fireEvent.change(page.container.querySelector('input[type=file]')!, { target: { files: [file] } });
    await page.findByText('note.txt');
    hold(box);
    expect((page.getByRole('button', { name: '侧边对话' }) as HTMLButtonElement).disabled).toBe(true);
    expect(page.getByText('请先发送或移除附件')).toBeTruthy();
    fireEvent.click(page.getByRole('dialog'));
    fireEvent.click(page.getByLabelText('移除 note.txt'));
    hold(box);
    expect((page.getByRole('button', { name: '侧边对话' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([['agy', false], ['claude', true]])('offers a side chat for %s: %s', async (kind, side) => {
    const { page, box } = await open(kind);
    hold(box);
    expect([...page.getByRole('dialog').querySelectorAll('button')].map((b) => b.textContent))
      .toEqual(['新建对话', ...(side ? ['侧边对话'] : []), '模型与 effort', '使用额度']);
  });

  it('serves multiple groups and incomplete windows during work, refreshes on demand and never types in the pane', async () => {
    const { page, box, prompt, query } = await open('agy', 'working');
    hold(box);
    expect((page.getByRole('button', { name: '新建对话' }) as HTMLButtonElement).disabled).toBe(true);
    expect(query).not.toHaveBeenCalled();
    fireEvent.click(page.getByRole('button', { name: '使用额度' }));
    await page.findByText('Model A');
    expect(page.getByText('Model B')).toBeTruthy();
    expect(page.getByText('剩余 0%')).toBeTruthy();
    expect(page.getByText('暂不可用')).toBeTruthy();
    expect(page.getAllByRole('progressbar')).toHaveLength(3);
    expect(query).toHaveBeenCalledExactlyOnceWith(paneId, 'agent', false);
    fireEvent.click(page.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(paneId, 'agent', true));
    fireEvent.click(page.getByRole('button', { name: '关闭' }));
    expect(page.queryByRole('dialog')).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
  });

  it.each([['claude', '/usage'], ['agy', '/usage'], ['codex', '/status']])('only opens %s native usage on a separate explicit tap, and rechecks current status', async (kind, command) => {
    const { page, box, agent, live, prompt, query } = await open(kind);
    query.mockResolvedValue({ groups: [], updatedAt: null });
    vi.spyOn(api, 'screen').mockResolvedValue({ paneId, revision: 4, text: 'fixture limits', dialog: null, viewport: true });
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '使用额度' }));
    const label = '在当前窗格打开 ' + command;
    await page.findByText(label);
    expect(page.getByText(/工作站未能获取/)).toBeTruthy();
    expect(prompt).not.toHaveBeenCalled();
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={{ ...agent, status: 'working' }} />);
    expect((page.getByText('任务结束后可在当前窗格查看') as HTMLButtonElement).disabled).toBe(true);
    page.rerender(<AgentDetail paneId={paneId} live={live} agent={agent} />);
    fireEvent.click(page.getByText(label));
    await page.findByText('fixture limits');
    expect(prompt).toHaveBeenCalledExactlyOnceWith(paneId, command, 'agent');
  });

  it('shows only the weekly limit for a separately limited Claude model, and says when the numbers are a snapshot', async () => {
    const { page, box, query } = await open('claude');
    const account = { label: '', fiveHour: { remaining: 96, resetsAt: null }, weekly: { remaining: 54, resetsAt: null } };
    query.mockResolvedValueOnce({ groups: [account, { label: 'Fable', weekly: { remaining: 12, resetsAt: null } }], updatedAt: 1_900_000_000_000 });
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '使用额度' }));
    const fable = (await page.findByRole('heading', { name: 'Fable' })).closest('section')!;
    expect(fable.textContent).toContain('剩余 12%');
    expect(fable.textContent).not.toContain('5 小时额度');
    expect(page.getAllByText('5 小时额度')).toHaveLength(1);
    expect(page.getByText('工作站默认账号')).toBeTruthy();
    query.mockResolvedValueOnce({ groups: [account], updatedAt: 1_900_000_000_000, source: 'statusline' });
    fireEvent.click(page.getByRole('button', { name: '刷新' }));
    await page.findByText('当前会话的状态栏快照');
  });

  it('shows the last numbers at once and swaps in new ones by itself', async () => {
    const { page, box, query } = await open('claude');
    const snapshot = (remaining: number, state?: 'updating' | 'failed'): UsageSnapshot => (
      { groups: [{ label: '', weekly: { remaining, resetsAt: null } }, { label: 'Fable', notIncluded: true }], updatedAt: 1_900_000_000_000, state });
    let finish = (_: UsageSnapshot) => {};
    query.mockResolvedValueOnce(snapshot(60, 'updating'));
    query.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '使用额度' }));
    await page.findByText('剩余 60%');
    expect(page.getByText('套餐不含，需另购用量')).toBeTruthy();
    expect((page.getByRole('button', { name: '正在刷新…' }) as HTMLButtonElement).disabled).toBe(true);
    expect(query).toHaveBeenLastCalledWith(paneId, 'agent', true);
    await act(async () => { finish(snapshot(55)); });
    await page.findByText('剩余 55%');
    expect(page.queryByText('剩余 60%')).toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
    query.mockResolvedValueOnce(snapshot(55, 'failed'));
    fireEvent.click(page.getByRole('button', { name: '刷新' }));
    expect((await page.findByRole('alert')).textContent).toContain('额度请求失败');
    expect(page.getByText('剩余 55%')).toBeTruthy();
  });

  it('marks old numbers and windows that have just reset until the new ones arrive', async () => {
    const { page, box, query } = await open('claude');
    const resetsAt = 2_000_000_000_000;
    const fable = (w: object) => ({ label: 'Fable', weekly: { remaining: 7, resetsAt, ...w } });
    const old: UsageSnapshot = {
      groups: [{ label: '', fiveHour: { remaining: null, resetsAt: null }, weekly: { remaining: 43, resetsAt } }, fable({ stale: true })],
      updatedAt: 1_900_000_000_000, state: 'updating',
    };
    let finish = (_: UsageSnapshot) => {};
    query.mockResolvedValueOnce(old);
    query.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '使用额度' }));
    await page.findByText('正在查询…');
    expect(page.getByText('剩余 43%')).toBeTruthy();
    expect(page.getByText('上次剩余 7%').className).toBe('old');
    expect(page.getByText('灰色是上次的数，正在更新')).toBeTruthy();
    expect(page.queryByText('暂不可用')).toBeNull();
    const rows = () => page.container.querySelectorAll('.limit progress').length + page.container.querySelectorAll('.limit small').length;
    expect(rows()).toBe(6);
    await act(async () => { finish({ ...old, groups: [{ ...old.groups[0]!, fiveHour: { remaining: 95, resetsAt } }, fable({ remaining: 5 })], state: undefined }); });
    expect(page.getByText('剩余 95%')).toBeTruthy();
    expect(page.getByText('剩余 5%').className).toBe('');
    expect(page.getByText(/^更新于/)).toBeTruthy();
    expect(rows()).toBe(6);
    // 没查到：不再说正在查询
    query.mockResolvedValueOnce({ ...old, state: 'failed' });
    fireEvent.click(await page.findByRole('button', { name: '刷新' }));
    await page.findByRole('alert');
    expect(page.getByText('暂不可用')).toBeTruthy();
    expect(page.getByText('上次剩余 7%')).toBeTruthy();
  });

  it('distinguishes a connection failure and retries without sending a prompt', async () => {
    const { page, box, query, prompt } = await open('agy');
    query.mockRejectedValueOnce(new OfflineError('network'));
    hold(box);
    fireEvent.click(page.getByText('使用额度'));
    await page.findByText('电脑离线，请稍后再试');
    fireEvent.click(page.getByRole('button', { name: '刷新' }));
    await page.findByText('Model A');
    expect(page.queryByText('电脑离线，请稍后再试')).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('drops a late quota response if a new session replaces the one that opened the sheet', async () => {
    const { page, box, query, chat } = await open('claude');
    let finish!: (data: UsageSnapshot) => void;
    query.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    hold(box);
    fireEvent.click(page.getByText('使用额度'));
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    chat.mockResolvedValue({
      mode: 'chat', items: [{ id: 'msg2', kind: 'user', ts: null, text: 'next fixture' }],
      agentId: 'next', before: null, end: 200, transcriptId: 'next-fixture',
    });
    act(() => handleServerMsg({ type: 'chat_reset', paneId }));
    await page.findByText('next fixture');
    await act(async () => { finish(usage); });
    expect(page.queryByText('Model A')).toBeNull();
    expect(page.queryByRole('dialog')).toBeNull();
  });

  it('does not submit to a changed target and refreshes the agent identity', async () => {
    const { page, box, prompt, chat } = await open('codex');
    prompt.mockRejectedValue(new ApiError(409, 'agent_changed'));
    hold(box);
    fireEvent.click(page.getByText('新建对话'));
    await page.findByText('会话已变化，请重新确认当前会话');
    await waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it('opens the model panel from the menu', async () => {
    const { page, box } = await open('claude');
    vi.spyOn(api, 'models').mockResolvedValue({ models: [{ id: 'opus', label: 'Opus', efforts: ['low'] }], current: null, scope: 'default' });
    hold(box);
    fireEvent.click(page.getByRole('button', { name: '模型与 effort' }));
    expect(await page.findByRole('radio', { name: 'Opus' })).toBeTruthy();
    expect(page.getByRole('dialog', { name: '模型与 effort' })).toBeTruthy();
  });
});
