// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, cleanup, waitFor, fireEvent, within } from '@testing-library/preact';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { activity, handleServerMsg, liveState, pendingInputs, screen, suggestion } from '../../src/web/state.js';
import { setSkinPreference } from '../../src/web/theme.js';
import type { LiveHandle } from '../../src/web/live.js';
import { summary } from './fixtures.js';
import { setHandoff } from '../../src/web/launch-handoff.js';

afterEach(() => {
  cleanup();
  setSkinPreference('classic');
  suggestion.value = null;
  vi.unstubAllGlobals();
  localStorage.clear();
  liveState.value = 'connecting';
  activity.value = null;
  pendingInputs.value = null;
  screen.value = null;
});

function stubFetch() {
  const f = vi.fn(async (url: string) => {
    const body = String(url).includes('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'transcript', agentId: 'agent' } : { ok: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', f);
  return f;
}

const posts = (fetch: ReturnType<typeof vi.fn>) => fetch.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
  .map(([url, init]) => [String(url).split('/').at(-1), JSON.parse(String((init as RequestInit).body))]);

function slashFetch(paneId: string) {
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
      : url.includes('/screen') ? { paneId, text: '/\n  /clear   清空上下文', revision: 1, dialog: null,
        ...(url.endsWith('?view=visible') ? { viewport: true } : {}) }
      : { ok: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const liveStub = () => ({ watch: vi.fn<LiveHandle['watch']>(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() });

describe('AgentDetail', () => {
  it('keeps remote Claude suggestions separate from the draft and side chat in Linear', async () => {
    setSkinPreference('linear');
    const fetch = stubFetch();
    const paneId = 'build-box~w1:p1';
    const agent = summary({ paneId, kind: 'claude', status: 'done', recentlyDone: true });
    const page = render(<AgentDetail paneId={paneId} live={liveStub()} agent={agent} />);
    await page.findByRole('button', { name: '侧边对话' });
    const input = await page.findByRole('textbox') as HTMLTextAreaElement;
    const suggest = (target: string, text: string | null) => act(() => {
      handleServerMsg({ type: 'suggestion', paneId: target, text });
    });
    suggest('w1:p1', '另一台机器的建议');
    expect(page.container.querySelector('.offer')).toBeNull();
    suggest(paneId, '补充一个测试');
    expect(page.container.querySelector('.offer')?.textContent).toBe('补充一个测试');
    expect(input.value).toBe('');
    expect(page.getByRole('button', { name: '侧边对话' })).toBeTruthy();
    fireEvent.click(page.getByRole('button', { name: '填入建议：补充一个测试' }));
    expect(input.value).toBe('补充一个测试');
    expect(page.container.querySelector('.offer')).toBeNull();
    expect(posts(fetch)).toEqual([]);
    fireEvent.input(input, { target: { value: '我的草稿' } });
    suggest(paneId, '下一条建议');
    expect(input.value).toBe('我的草稿');
    fireEvent.input(input, { target: { value: '' } });
    expect(page.getByText('填入')).toBeTruthy();
    suggest(paneId, null);
    expect(page.queryByText('填入')).toBeNull();
  });

  it('keeps the remote machine label separate from the truncated workspace path', async () => {
    stubFetch();
    const paneId = 'build-box~w1:p1';
    const agent = summary({ paneId, cwdName: 'a-long-synthetic-workspace-name' });
    const page = render(<AgentDetail paneId={paneId} live={liveStub()} agent={agent} />);
    await page.findByRole('textbox');
    expect(page.container.querySelector('.dh .ws-machine')?.textContent).toBe('build-box');
    expect(page.container.querySelector('.detail-location')?.textContent).toContain(agent.cwdName);
  });

  it('shows readable messages and the older-page control when a chat page is limited', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      mode: 'chat', items: [{ kind: 'assistant', id: 'preview', ts: null, markdown: '可读取的合成回复' }],
      before: 100, end: 220, transcriptId: 'fixture', agentId: 'agent', limited: true,
    }), { headers: { 'content-type': 'application/json' } })));
    const page = render(<AgentDetail paneId="w1:p1" live={liveStub()} agent={summary({ paneId: 'w1:p1' })} />);
    await page.findByText('可读取的合成回复');
    expect(page.getByText('部分较长的记录已截断、分开显示或跳过')).toBeTruthy();
    expect(page.getByRole('button', { name: '加载更早的内容' })).toBeTruthy();
  });
  it('shows chat automatically when a terminal-only pane becomes identifiable', async () => {
    const paneId = 'w1:p1';
    let named = false;
    const f = vi.fn(async (url: string) => {
      const body = url.endsWith('/chat')
        ? (named ? { mode: 'chat', agentId: 'new', items: [{ id: 'm', kind: 'user', text: 'fixture message', ts: null }], before: null, end: 1, transcriptId: 'test' }
          : { mode: 'terminal', reason: '等待会话名称', agentId: 'old' })
        : { paneId, text: '', revision: 1 };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', f);
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} live={live} agent={summary({ paneId, chatMode: 'terminal' })} />);
    await page.findByText('等待会话名称');
    expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ page: { reason: '等待会话名称', verified: true } });
    named = true;
    handleServerMsg({ type: 'chat_reset', paneId });
    await page.findByText('fixture message');
  });
  it('tells the gateway about a late terminal answer and opens the chat when told it is out of date', async () => {
    const paneId = 'w1:p1';
    let written = false;
    let releaseFirst: () => void = () => {};
    const firstAnswer = new Promise<void>((r) => { releaseFirst = r; });
    let chatCalls = 0;
    const f = vi.fn(async (url: string) => {
      if (url.endsWith('/chat')) {
        chatCalls++;
        // 第一次请求在服务器上算出的是"还没有对话"，但回复晚到
        const body = chatCalls === 1 || !written
          ? { mode: 'terminal', reason: 'noConversation', agentId: 'pane-agent' }
          : { mode: 'chat', agentId: 'pane-agent', items: [{ id: 'm', kind: 'user', text: 'first fixture message', ts: null }], before: null, end: 1, transcriptId: 'test' };
        if (chatCalls === 1) await firstAnswer;
        return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ paneId, text: '', revision: 1 }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', f);
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} live={live} agent={summary({ paneId, chatMode: 'terminal' })} />);
    await waitFor(() => expect(chatCalls).toBe(1));
    // 加载期间没有可以核对的页面
    expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({});
    written = true;
    releaseFirst();
    await waitFor(() => expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ page: { reason: 'noConversation', verified: true } }));
    expect(chatCalls).toBe(1);
    handleServerMsg({ type: 'chat_reset', paneId });
    await page.findByText('first fixture message');
  });

  it('stays in the chat view with the input box while a new Claude or Codex has no conversation yet', async () => {
    const paneId = 'w1:p1';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat')
        ? { mode: 'terminal', reason: 'noConversation', agentId: 'pane-agent' }
        : { paneId, text: 'terminal output', revision: 1, dialog: null };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} live={liveStub()} agent={summary({ paneId, chatMode: 'terminal' })} />);
    await page.findByText('还没有对话，发出第一条消息后显示');
    expect(page.getByRole('button', { name: '对话' }).getAttribute('aria-pressed')).toBe('true');
    expect(page.getByRole('textbox')).toBeTruthy();
    expect(page.queryByText('terminal output')).toBeNull();
  });

  it('shows when the last turn ended only after the agent has finished', async () => {
    const start = new Date(2030, 4, 20, 14, 26).getTime();
    const items = [
      { kind: 'user', id: 'u1', ts: start, text: '合成提问' },
      { kind: 'assistant', id: 'a1', ts: start + 6 * 60_000, markdown: '合成回复' },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      mode: 'chat', items, before: null, end: 42, transcriptId: 'fixture', agentId: 'agent',
    }), { headers: { 'content-type': 'application/json' } })));
    const live = liveStub();
    const show = (p: Partial<Parameters<typeof summary>[0]>) => <AgentDetail paneId="w1:p1" live={live} agent={summary({ paneId: 'w1:p1', ...p })} />;
    const page = render(show({ status: 'working' }));
    await page.findByText('合成回复');
    const label = () => page.container.querySelector('.turn-end')?.textContent;
    expect(label()).toBeUndefined();
    page.rerender(show({ status: 'blocked' }));
    expect(label()).toBeUndefined();
    page.rerender(show({ status: 'done' }));
    expect(label()).toBe('14:32 结束');
    page.rerender(show({ status: 'idle', kind: 'codex' }));
    expect(label()).toBe('14:32 结束');
    page.rerender(show({ status: 'idle', kind: 'agy' }));
    expect(label()).toBe('约 14:32 结束');
  });

  it('shows pause state and resumes on tap', async () => {
    stubFetch();
    const live = liveStub();
    liveState.value = 'paused';
    const { findByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={live} />);
    fireEvent.click(await findByText('已暂停，点一下继续'));
    expect(live.resume).toHaveBeenCalled();
  });

  it('keeps step progress out of the header', async () => {
    stubFetch();
    const turn = { steps: 23, startedAt: Date.now() - 12 * 60_000 };
    const page = render(
      <AgentDetail paneId="w1:p1" live={liveStub()} agent={summary({ paneId: 'w1:p1', status: 'working', preview: 'Bash · npm test', turn })} />,
    );
    expect(page.getByText('进行中')).toBeTruthy();
    expect(page.container.textContent).not.toContain('第 23 步');
  });

  it('shows offline state', async () => {
    stubFetch();
    liveState.value = 'offline';
    const { findByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={liveStub()} />);
    await findByText('电脑离线');
  });

  it('shows the terminal key error, reconfirms in place without auto-resending, and uses the refreshed identity', async () => {
    let currentAgent = 'agent-old';
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/keys')) {
        const sentAgent = new Headers(init?.headers).get('x-herdr-agent');
        const matched = sentAgent === currentAgent;
        return new Response(JSON.stringify(matched ? { ok: true } : { error: 'agent_changed' }), {
          status: matched ? 200 : 409, headers: { 'content-type': 'application/json' },
        });
      }
      const body = url.endsWith('/chat')
        ? { mode: 'terminal', reason: '', agentId: currentAgent }
        : { paneId: 'w1:p1', text: 'fixture screen', revision: 1, dialog: null };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const page = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={liveStub()} />);
    await page.findByText('fixture screen');
    currentAgent = 'agent-new';
    fireEvent.click(await page.findByRole('button', { name: 'Esc' }));
    expect((await page.findByRole('alert')).textContent).toContain('会话已变化，请重新确认当前会话');
    fireEvent.click(page.getByRole('button', { name: '重新确认会话' }));
    await waitFor(() => {
      expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/chat'))).toHaveLength(2);
      expect(page.getByRole<HTMLButtonElement>('button', { name: 'Esc' }).disabled).toBe(false);
    });
    // Reconfirming never resends the failed key by itself.
    expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/keys'))).toHaveLength(1);
    fireEvent.click(page.getByRole('button', { name: 'Esc' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/keys'))).toHaveLength(2));
    expect(new Headers((fetch.mock.calls.at(-1)?.[1] as RequestInit)?.headers).get('x-herdr-agent')).toBe('agent-new');
  });

  it('preserves unsent composer draft across in-place session reconfirmation and avoids duplicate capacity opaque errors', async () => {
    let currentAgent = 'agent-old';
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/prompt')) {
        const sentAgent = new Headers(init?.headers).get('x-herdr-agent');
        if (sentAgent !== currentAgent) {
          return new Response(JSON.stringify({ error: 'agent_changed' }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        mode: 'chat', items: [{ kind: 'assistant', id: 'm1', ts: null, markdown: `回复 ${currentAgent}` }],
        before: null, end: 10, transcriptId: `tr-${currentAgent}`, agentId: currentAgent,
      }), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const page = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={liveStub()} />);
    await page.findByText('回复 agent-old');
    currentAgent = 'agent-new';
    const box = page.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.input(box, { target: { value: '保留的草稿消息' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    expect((await page.findByRole('alert')).textContent).toContain('会话已变化，请重新确认当前会话');
    expect(box.value).toBe('保留的草稿消息');
    fireEvent.click(page.getByRole('button', { name: '重新确认会话' }));
    await page.findByText('回复 agent-new');
    expect(box.value).toBe('保留的草稿消息');
    expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/prompt'))).toHaveLength(1);
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(box.value).toBe(''));
    expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/prompt'))).toHaveLength(2);
  });

  it('silently fills a missing terminal identity once the pane state updates', async () => {
    const paneId = 'w1:p1';
    let currentAgent: string | null = null;
    let currentReason = '等待同步';
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/keys')) {
        return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
      }
      const body = url.endsWith('/chat')
        ? { mode: 'terminal', reason: currentReason, agentId: currentAgent }
        : { paneId, text: 'terminal output', revision: 1, dialog: null };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    liveState.value = 'open';
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, chatMode: 'terminal', title: '初始标题' })} live={live} />);
    await page.findByText('等待同步');
    currentAgent = 'agent-ready';
    currentReason = '同步完成';
    expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ page: { reason: '等待同步', verified: false } });
    handleServerMsg({ type: 'chat_reset', paneId });
    await page.findByText('同步完成');
    await waitFor(() => expect(page.container.querySelector('.term')?.textContent).toBe('terminal output'));
    fireEvent.click(page.getByRole('button', { name: 'Esc' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([u]) => String(u).endsWith('/keys'))).toHaveLength(1));
    expect(new Headers((fetch.mock.calls.at(-1)?.[1] as RequestInit)?.headers).get('x-herdr-agent')).toBe('agent-ready');
  });

  it.each(['Esc', 'Enter'] as const)('keeps chat mounted and closes the picker when %s returns to the Codex input', async (finish) => {
    const paneId = 'w1:p1';
    const menu = { paneId, text: '之前的终端输出\n\u001b[1mSelect Model\u001b[0m\n› Model A\n  Model B\nenter select · esc back',
      revision: 1, dialog: null, viewport: true as const };
    const models = menu.text.replace('› Model A\n  Model B', '  Model A\n› Model B');
    const reasoning = '\u001b[1mSelect Reasoning Level for Model B\u001b[0m\n› 1. Medium\nenter default · s session · esc back';
    const composer = '────────\n\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m\n────────\nfixture medium';
    let frame = menu.text;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/keys')) {
        const [key] = JSON.parse(String(init?.body)).keys;
        if (key === 'Down') frame = models;
        if (key === 'Enter') frame = frame === reasoning ? composer : reasoning;
        if (key === 'Esc') frame = frame === reasoning ? models : composer;
      }
      const body = url.endsWith('/chat')
        ? { mode: 'chat', items: [{ kind: 'assistant', id: 'reply', ts: null, markdown: '合成对话' }],
          before: null, end: 42, transcriptId: 'transcript', agentId: 'agent' }
        : url.endsWith('/screen?view=visible') ? { ...menu, text: frame } : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, kind: 'codex' })} live={live} />);
    const reply = await page.findByText('合成对话');
    const input = page.getByRole('textbox');
    fireEvent.input(input, { target: { value: '/model' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));

    const panel = within(await page.findByRole('region', { name: '指令结果' }));
    const title = await panel.findByText('Select Model');
    expect(title.closest('.term')?.textContent).not.toContain('之前的终端输出');
    expect(page.getByRole('button', { name: '对话', pressed: true })).toBeTruthy();
    expect(page.getByRole('button', { name: '终端', pressed: false })).toBeTruthy();
    expect(page.getByText('合成对话')).toBe(reply);
    const sent = (suffix: string) => fetch.mock.calls.filter(([url]) => url.endsWith(suffix)).map(([, init]) => init);
    expect(sent('/prompt').map((init) => JSON.parse(String(init?.body)))).toEqual([{ text: '/model' }]);
    expect(new Headers(sent('/prompt')[0]?.headers).get('x-herdr-agent')).toBe('agent');
    expect(live.watch.mock.calls.at(-1)).toEqual([paneId, true, expect.any(Function), true]);

    const press = async (label: string) => {
      const button = await waitFor(() => {
        const key = panel.getByRole<HTMLButtonElement>('button', { name: label });
        expect(key.disabled).toBe(false);
        return key;
      });
      fireEvent.click(button);
    };
    await press('↓');
    await panel.findByText(/› Model B/);
    await press('回车');
    await panel.findByText('Select Reasoning Level for Model B');
    if (finish === 'Esc') {
      await press('Esc');
      await panel.findByText('Select Model');
      await press('Esc');
    } else {
      await press('回车');
    }
    await waitFor(() => expect(page.queryByRole('region', { name: '指令结果' })).toBeNull());
    expect(sent('/keys').map((init) => JSON.parse(String(init?.body)).keys)).toEqual(
      finish === 'Esc' ? [['Down'], ['Enter'], ['Esc'], ['Esc']] : [['Down'], ['Enter'], ['Enter']],
    );
    expect(page.getByText('合成对话')).toBe(reply);
    await waitFor(() => expect(live.watch.mock.calls.at(-1)).toEqual([paneId, false, expect.any(Function), false]));

    fireEvent.input(page.getByRole('textbox'), { target: { value: '/src/main.ts' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sent('/prompt')).toHaveLength(2));
    expect(page.queryByText(/› Model B/)).toBeNull();
  });

  it('terminal input always types literally and keeps the normal keys', async () => {
    const paneId = 'w1:p1';
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
      const body = url.endsWith('/chat')
        ? { mode: 'terminal', reason: '', agentId: 'agent' }
        : url.includes('/screen') ? { paneId, revision: 1, text: 'fixture screen', dialog: null,
          ...(url.endsWith('?view=visible') ? { viewport: true } : {}) } : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('fixture screen');
    const input = page.getByRole('textbox');
    fireEvent.input(input, { target: { value: '/' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(''));
    fireEvent.input(input, { target: { value: '/tmp' } });
    fireEvent.click(page.getByRole('button', { name: '发送文字' }));
    await waitFor(() => expect(posts(fetch)).toHaveLength(2));
    fireEvent.click(page.getByRole('button', { name: '回车' }));
    await waitFor(() => expect(posts(fetch)).toEqual([
      ['text', { text: '/' }], ['text', { text: '/tmp' }], ['keys', { keys: ['Enter'] }],
    ]));
    const backspace = page.getByRole<HTMLButtonElement>('button', { name: '退格' });
    expect(backspace.textContent).toBe('⌫');
    await waitFor(() => expect(backspace.disabled).toBe(false));
    fireEvent.click(backspace);
    await waitFor(() => expect(posts(fetch).at(-1)).toEqual(['keys', { keys: ['Backspace'] }]));
    const request = fetch.mock.calls.findLast(([, init]) => init?.method === 'POST');
    expect(new Headers(request?.[1]?.headers).get('x-herdr-agent')).toBe('agent');
    expect(page.queryByRole('button', { name: /^[123]$/ })).toBeNull();
    expect(page.queryByText(/↑ ↓ 选择，回车确认/)).toBeNull();
  });

  it.each(['收起', '终端'] as const)('removes a bare slash from the agent when its panel is left via %s', async (exit) => {
    const paneId = 'w1:p1';
    const fetch = slashFetch(paneId);
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    await page.findByRole('region', { name: '指令结果' });
    fireEvent.click(page.getByRole('button', { name: exit === '收起' ? '收起指令结果' : '终端' }));
    await waitFor(() => expect(posts(fetch)).toEqual([['text', { text: '/' }], ['keys', { keys: ['Backspace'] }]]));
  });

  it('keeps the agent input when a slash menu entry was chosen', async () => {
    const paneId = 'w1:p1';
    const fetch = slashFetch(paneId);
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    const panel = within(await page.findByRole('region', { name: '指令结果' }));
    const enter = await waitFor(() => {
      const key = panel.getByRole<HTMLButtonElement>('button', { name: '回车' });
      expect(key.disabled).toBe(false);
      return key;
    });
    fireEvent.click(enter);
    await waitFor(() => expect(posts(fetch)).toHaveLength(2));
    fireEvent.click(page.getByRole('button', { name: '收起指令结果' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(posts(fetch)).toEqual([['text', { text: '/' }], ['keys', { keys: ['Enter'] }]]);
  });

  it('shows the approval card when the agent asks during a command', async () => {
    const paneId = 'w1:p1';
    const dialog = { title: '需要你确认', detail: 'rm -rf dist', options: [
      { key: '1', label: 'Yes', labelZh: '允许', role: 'allow' },
      { key: '3', label: 'No', labelZh: '拒绝', role: 'deny' },
    ] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
        : url.endsWith('/screen?view=visible') ? { paneId, text: 'Compacting…', revision: 1, dialog: null, viewport: true }
        : url.endsWith('/screen') ? { paneId, text: 'Allow?', revision: 2, dialog }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'working' })} live={live} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/compact' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    await page.findByRole('region', { name: '指令结果' });
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={live} />);
    await page.findByRole('button', { name: '允许' });
    expect(page.queryByRole('region', { name: '指令结果' })).toBeNull();
  });

  it('shows the current Codex screen with Esc when a command needs the empty composer', async () => {
    const paneId = 'w1:p1';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const prompt = url.endsWith('/prompt');
      const body = prompt ? { error: 'agent_command_needs_input' }
        : url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
        : { paneId, text: 'Other menu', revision: 1, viewport: true, dialog: null };
      return new Response(JSON.stringify(body), { status: prompt ? 409 : 200, headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, kind: 'codex' })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/model' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    const panel = within(await page.findByRole('region', { name: '指令结果' }));
    await panel.findByRole('heading', { name: 'Codex 当前界面' });
    await panel.findByText('Other menu');
    expect(panel.getByRole('alert').textContent).toContain('按 Esc');
    expect(panel.getByRole('button', { name: 'Esc' })).toBeTruthy();
    expect(panel.queryByRole('button', { name: '回车' })).toBeNull();
    expect(page.getByRole('button', { name: '对话', pressed: true })).toBeTruthy();
  });

  it('closes the needs-input notice once Esc brings back the Codex input', async () => {
    const paneId = 'w1:p1';
    let frame = 'Other menu';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const prompt = url.endsWith('/prompt');
      if (url.endsWith('/keys') && JSON.parse(String(init?.body)).keys[0] === 'Esc') frame = '────────\n› Ask Codex to do anything\n────────';
      const body = prompt ? { error: 'agent_command_needs_input' }
        : url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
        : url.includes('/screen') ? { paneId, text: frame, revision: frame.length, viewport: true, dialog: null } : { ok: true };
      return new Response(JSON.stringify(body), { status: prompt ? 409 : 200, headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, kind: 'codex' })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/status' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    const panel = within(await page.findByRole('region', { name: '指令结果' }));
    await panel.findByText('Other menu');
    fireEvent.click(panel.getByRole('button', { name: 'Esc' }));
    await waitFor(() => expect(page.queryByRole('region', { name: '指令结果' })).toBeNull());
    expect(page.getByRole('textbox')).toBeTruthy();
  });

  it('keeps Esc usable in a command panel when the screen cannot be read', async () => {
    const paneId = 'w1:p1';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/screen')) return new Response(JSON.stringify({ error: 'herdr_unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
      const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' } : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/status' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    const panel = within(await page.findByRole('region', { name: '指令结果' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(panel.getByRole<HTMLButtonElement>('button', { name: 'Esc' }).disabled).toBe(false);
    expect(panel.getByRole<HTMLButtonElement>('button', { name: '回车' }).disabled).toBe(true);
  });

  it('switches to the terminal after a command panel closes on a pane that lost its transcript', async () => {
    const paneId = 'w1:p1';
    let chats = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat')
        ? (++chats === 1 ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
          : { mode: 'terminal', reason: '找不到对话记录', agentId: 'agent' })
        : url.includes('/screen') ? { paneId, text: 'fixture', revision: 1, dialog: null, ...(url.endsWith('?view=visible') ? { viewport: true } : {}) }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('还没有对话');
    fireEvent.input(page.getByRole('textbox'), { target: { value: '/status' } });
    fireEvent.click(page.getByRole('button', { name: '发送' }));
    await page.findByRole('region', { name: '指令结果' });
    handleServerMsg({ type: 'chat_reset', paneId });
    await waitFor(() => expect(chats).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.click(page.getByRole('button', { name: '收起指令结果' }));
    await waitFor(() => expect(page.getByRole('button', { name: '终端', pressed: true })).toBeTruthy());
  });

  it('resumes from the received position without re-fetching when the connection reopens', async () => {
    const f = stubFetch();
    const live = liveStub();
    liveState.value = 'open';
    const { findByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={live} />);
    const chats = () => f.mock.calls.filter((c) => String(c[0]).includes('/chat')).length;
    await waitFor(() => expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ after: 42, transcriptId: 'transcript', page: { reason: null, verified: true } }));
    liveState.value = 'offline';
    await findByText('电脑离线');
    liveState.value = 'open';
    handleServerMsg({ type: 'chat_upsert', paneId: 'w1:p1', end: 80, items: [{ kind: 'assistant', id: 'a', ts: null, markdown: '补上的回复' }] });
    await findByText('补上的回复');
    expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ after: 80, transcriptId: 'transcript', page: { reason: null, verified: true } });
    expect(chats()).toBe(1);
  });

  it('fetches a replacement page after chat_reset', async () => {
    const f = stubFetch();
    const live = liveStub();
    const { findByText, queryByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={live} />);
    await waitFor(() => expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ after: 42, transcriptId: 'transcript', page: { reason: null, verified: true } }));
    handleServerMsg({ type: 'chat_upsert', paneId: 'w1:p1', end: 80, items: [{ kind: 'assistant', id: 'a', ts: null, markdown: '旧回复' }] });
    await findByText('旧回复');
    handleServerMsg({ type: 'chat_reset', paneId: 'w1:p1' });
    await findByText('还没有对话');
    expect(queryByText('旧回复')).toBeNull();
    expect(live.watch.mock.calls.at(-1)?.[2]?.()).toEqual({ after: 42, transcriptId: 'transcript', page: { reason: null, verified: true } });
    expect(f.mock.calls.filter((c) => String(c[0]).includes('/chat'))).toHaveLength(2);
  });

  it('shows the working bubble for this pane only while working in chat', async () => {
    stubFetch();
    const live = liveStub();
    const paneId = 'w1:p1';
    const agent = summary({ paneId, status: 'working' });
    activity.value = { paneId: 'w1:p2', activity: { elapsedSec: 72, tokens: '1.2k' } };
    const { findByText, rerender, queryByText, getByRole } = render(<AgentDetail paneId={paneId} agent={agent} live={live} />);
    await findByText('正在输出…');
    handleServerMsg({ type: 'activity', paneId, activity: { elapsedSec: 72, tokens: '1.2k' } });
    await findByText('正在输出 · 1分12秒 · ↓ 1.2k tokens');
    fireEvent.click(getByRole('button', { name: '终端' }));
    expect(queryByText(/正在输出/)).toBeNull();
    fireEvent.click(getByRole('button', { name: '对话' }));
    await findByText('正在输出…');
    rerender(<AgentDetail paneId={paneId} agent={{ ...agent, status: 'done' }} live={live} />);
    expect(queryByText(/正在输出/)).toBeNull();
  });

  it('loads terminal history only when switching away from the compact approval', async () => {
    const paneId = 'w1:p1';
    const requests: boolean[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/chat')) return Response.json({ mode: 'chat', items: [], before: null, end: 1, transcriptId: 'test', agentId: 'agent' });
      const compact = new Headers(init.headers).get('x-herdr-compact') === '1';
      requests.push(compact);
      return Response.json({
        paneId, revision: 1, text: compact ? '' : 'synthetic terminal history', dialogOnly: compact,
        dialog: { title: 'Proceed?', detail: 'example', options: [{ key: '1', label: 'Yes', role: 'allow', labelZh: '允许' }] },
      });
    });
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={liveStub()} />);
    await page.findByText('Proceed?');
    expect(requests).toEqual([true]);
    fireEvent.click(page.getByRole('button', { name: '终端' }));
    await page.findByText('synthetic terminal history');
    expect(requests).toEqual([true, false]);
  });

  it('keeps ConfirmSheet in sent state when screen revision increments with the same dialog', async () => {
    const paneId = 'w1:p1';
    const dialog = {
      title: '需要你确认',
      detail: 'rm -rf dist',
      options: [
        { key: '1', label: 'Yes', labelZh: '允许', role: 'allow' as const },
        { key: '3', label: 'No', labelZh: '拒绝', role: 'deny' as const },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat')
        ? { mode: 'chat', items: [], before: null, end: 10, transcriptId: 'fixture', agentId: 'agent' }
        : url.includes('/screen')
          ? { paneId, text: 'Allow?', revision: 1, dialog }
          : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={liveStub()} />);
    fireEvent.click(await page.findByRole('button', { name: '允许' }));
    await page.findByText('已发送，等待 agent 继续…');
    // Echo redraw increments revision before leaving blocked; buttons must NOT reappear for the same dialog.
    handleServerMsg({ type: 'screen', snapshot: { paneId, text: 'Allow? 1', revision: 2, dialog } });
    expect(page.getByText('已发送，等待 agent 继续…')).toBeTruthy();
    expect(page.queryByRole('button', { name: '允许' })).toBeNull();
  });

  it('shows the launch notice and fills the composer from the handoff', async () => {
    stubFetch();
    setHandoff('w1:p1', { notice: '已在电脑上「p」工作区新开标签页', draft: '合成草稿' });
    const page = render(<AgentDetail paneId="w1:p1" live={liveStub()} agent={summary({ paneId: 'w1:p1' })} />);
    expect(await page.findByText('已在电脑上「p」工作区新开标签页')).toBeTruthy();
    expect(((await page.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('合成草稿');
    fireEvent.click(page.getByLabelText('关闭提示'));
    expect(page.queryByText('已在电脑上「p」工作区新开标签页')).toBeNull();
  });

  it('keeps the unverified answer notice after a redraw replaces the card', async () => {
    const paneId = 'w1:p1';
    const dialog = { id: 'a', title: 'Color?', detail: '', options: [
      { key: '1', role: 'other', label: 'Blue', labelZh: null },
      { key: '2', role: 'input', label: 'Type something.', labelZh: null },
    ] };
    let finish!: () => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/answer')) {
        await new Promise<void>((r) => { finish = r; });
        return Response.json({ error: 'dialog_answer_unverified' }, { status: 409 });
      }
      return Response.json(url.endsWith('/chat')
        ? { mode: 'chat', items: [], before: null, end: 10, transcriptId: 'fixture', agentId: 'agent' }
        : { paneId, text: 'question', revision: 1, dialog });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={liveStub()} />);
    fireEvent.input(await page.findByPlaceholderText('输入你的回答…'), { target: { value: 'green' } });
    fireEvent.click(page.getByLabelText('发送'));
    handleServerMsg({ type: 'screen', snapshot: { paneId, text: 'changed', revision: 2, dialog: { ...dialog, title: 'Updated?' } as never } });
    await page.findByText('Updated?');
    finish();
    await page.findByText(/文字可能已填入/);
    expect(page.getByRole('button', { name: '对话' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('answers a question in your own words and submits a multi-select through their own routes', async () => {
    const paneId = 'w1:p1';
    const color = { id: 'color', title: 'Which color do you want?', detail: '☐ Color', options: [
      { key: '1', label: 'Red', labelZh: null, role: 'other' },
      { key: '2', label: 'Type something.', labelZh: '自己输入回答', role: 'input' },
    ] };
    const fruit = { id: 'fruit', title: 'Which fruits do you want?', detail: 'Fruit', multiSelect: true, options: [
      { key: '1', label: 'Apple', labelZh: null, role: 'other', checked: true },
      { key: '2', label: 'Pear', labelZh: null, role: 'other', checked: false },
      { key: '3', label: 'Type something', labelZh: '自己输入回答', role: 'input', checked: false },
    ] };
    let dialog: object = color;
    const posts: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(String(init.body)) });
      const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 10, transcriptId: 'fixture', agentId: 'agent' }
        : url.includes('/screen') ? { paneId, text: 'question', revision: 1, dialog }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={live} />);
    const box = await page.findByPlaceholderText('输入你的回答…');
    fireEvent.input(box, { target: { value: 'Green please' } });
    fireEvent.click(page.getByLabelText('发送'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: '/herdr/api/agents/w1%3Ap1/answer', body: { key: '2', text: 'Green please', dialog: { id: 'color' } } });

    dialog = fruit;
    handleServerMsg({ type: 'screen', snapshot: { paneId, text: 'question 2', revision: 2, dialog: fruit as never } });
    fireEvent.click(await page.findByRole('button', { name: '提交' }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toEqual({ url: '/herdr/api/agents/w1%3Ap1/submit', body: { dialog: { id: 'fruit' } } });
    handleServerMsg({ type: 'screen', snapshot: { paneId, text: 'question 3', revision: 3, dialog: { ...fruit, id: 'more', title: 'Which more fruits do you want?' } as never } });
    await page.findByText('Which more fruits do you want?');
    const extraBox = page.getByPlaceholderText('补充其他答案（可选）…') as HTMLTextAreaElement;
    fireEvent.input(extraBox, { target: { value: 'Kiwi too' } });
    // Toggling a checkbox updates dialog.id and checked flags without wiping typed extra text.
    handleServerMsg({ type: 'screen', snapshot: { paneId, text: 'question 3b', revision: 4, dialog: {
      ...fruit, id: 'more-ticked', title: 'Which more fruits do you want?',
      options: [
        { key: '1', label: 'Apple', labelZh: null, role: 'other', checked: true },
        { key: '2', label: 'Pear', labelZh: null, role: 'other', checked: true },
        { key: '3', label: 'Type something', labelZh: '自己输入回答', role: 'input', checked: false },
      ],
    } as never } });
    await page.findByRole('button', { name: '☑ Pear' });
    expect((page.getByPlaceholderText('补充其他答案（可选）…') as HTMLTextAreaElement).value).toBe('Kiwi too');
    fireEvent.click(page.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]!.body).toEqual({ dialog: { id: 'more-ticked' }, text: 'Kiwi too' });
  });

  it('opens this turn\'s changes from the chat and puts a question about one into the input box', async () => {
    const paneId = 'w1:p1';
    const edit = { path: '/repo/my-project/src/a.ts', op: 'edit', added: 2, removed: 1, hunks: [{ oldStart: 3, newStart: 3, lines: [' a', '-b', '+B', '+C'] }] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat') ? { mode: 'chat', before: null, end: 42, transcriptId: 'fixture', agentId: 'agent', items: [
        { kind: 'user', id: 'u1', ts: null, text: '改一下' },
        { kind: 'tool', id: 't1', ts: null, name: 'Edit', summary: 'Edit · a.ts', status: 'ok', input: '', output: 'ok', diff: [edit] },
      ] }
        : url.endsWith('/changes') ? { mode: 'changes', complete: true, cut: false, checks: [], files: 1, added: 2, removed: 1,
          groups: [{ why: '改一下 a', edits: [{ ...edit, risks: [] }] }] }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'idle', cwd: '/repo/my-project' })} live={liveStub()} />);
    await page.findByText('Edit · a.ts');
    const entry = page.container.querySelector('.changes-entry') as HTMLButtonElement;
    expect(entry.textContent).toBe('改动+2−1');
    expect(entry.getAttribute('aria-label')).toBe('本轮改动 · 1 个文件 +2 −1');
    expect(page.container.querySelector('.changes-card')?.textContent).toContain('本轮改动 · 1 个文件');
    fireEvent.click(entry);
    fireEvent.click(await page.findByRole('button', { name: '问 agent' }));
    expect(page.queryByRole('dialog', { name: '改动' })).toBeNull();
    expect(((await page.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('关于 src/a.ts 第 3 行的这处改动：\n```diff\n-b\n+B\n+C\n```\n');
  });

  it.each(['claude', 'codex', 'agy'] as const)('opens the uncommitted changes when a %s turn has no known edits', async (kind) => {
    const paneId = 'w1:p1';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/chat')
      ? { mode: 'chat', before: null, end: 42, transcriptId: 'fixture', agentId: 'agent', items: [{ kind: 'user', id: 'u1', ts: null, text: '问个问题' }, { kind: 'assistant', id: 'a1', ts: null, markdown: '合成回答' }] }
      : url.endsWith('/uncommitted') ? { mode: 'none' } : url.endsWith('/changes') ? { mode: 'unsupported' } : { ok: true }), { headers: { 'content-type': 'application/json' } })));
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, kind, status: 'idle' })} live={liveStub()} />);
    await page.findByText('合成回答');
    expect(page.container.querySelector('.changes-card')).toBeNull();
    const entry = page.getByRole('button', { name: '查看改动' });
    expect(entry.textContent).toBe('改动');
    fireEvent.click(entry);
    // Antigravity 的对话里看不出这一轮改没改，先看「本轮」
    const tab = kind === 'agy' ? '本轮' : '未提交';
    expect((await page.findByRole('button', { name: tab })).getAttribute('aria-pressed')).toBe('true');
  });

  it('brings back the text you were typing after an approval card', async () => {
    const paneId = 'w1:p1';
    const dialog = { title: '需要你确认', detail: 'rm -rf dist', options: [
      { key: '1', label: 'Yes', labelZh: '允许', role: 'allow' },
      { key: '3', label: 'No', labelZh: '拒绝', role: 'deny' },
    ] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
        : url.includes('/screen') ? { paneId, text: 'Allow?', revision: 2, dialog }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'idle' })} live={live} />);
    fireEvent.input(await page.findByRole('textbox'), { target: { value: '没打完的合成消息' } });
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={live} />);
    await page.findByRole('button', { name: '允许' });
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'idle' })} live={live} />);
    expect(((await page.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('没打完的合成消息');
  });

  it('does not bring back a launch draft that was already sent, after an approval', async () => {
    const paneId = 'w1:p1';
    const dialog = { title: '需要你确认', detail: 'rm -rf dist', options: [
      { key: '1', label: 'Yes', labelZh: '允许', role: 'allow' },
      { key: '3', label: 'No', labelZh: '拒绝', role: 'deny' },
    ] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const body = url.endsWith('/chat') ? { mode: 'chat', items: [], before: null, end: 42, transcriptId: 'fixture', agentId: 'agent' }
        : url.includes('/screen') ? { paneId, text: 'Allow?', revision: 2, dialog }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }));
    setHandoff(paneId, { notice: '已在电脑上「p」工作区新开标签页', draft: '合成草稿' });
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'idle' })} live={live} />);
    const box = (await page.findByRole('textbox')) as HTMLTextAreaElement;
    expect(box.value).toBe('合成草稿');
    const send = page.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(box.value).toBe(''));
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={live} />);
    await page.findByRole('button', { name: '允许' });
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'idle' })} live={live} />);
    expect(((await page.findByRole('textbox')) as HTMLTextAreaElement).value).toBe('');
  });
});


describe('AgentDetail attachments', () => {
  it('uploads a picked file and sends its id with the message and the interface language', async () => {
    const uploads: Array<{ url: string; type: string | null; name: string | null }> = [];
    class FakeXhr {
      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
      status = 0;
      responseText = '';
      timeout = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private url = '';
      private type: string | null = null;
      private name: string | null = null;
      open(_method: string, url: string) { this.url = url; }
      setRequestHeader(name: string, value: string) {
        if (name === 'content-type') this.type = value;
        if (name === 'x-herdr-upload-name') this.name = value;
      }
      getResponseHeader() { return 'application/json'; }
      abort() { this.onabort?.(); }
      send() {
        uploads.push({ url: this.url, type: this.type, name: this.name });
        this.status = 200;
        this.responseText = JSON.stringify({ id: 'up-1', name: 'build.log', size: 3, kind: 'file' });
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const fetch = vi.fn(async (url: string) => {
      const body = url.endsWith('/chat')
        ? { mode: 'chat', items: [{ kind: 'assistant', id: 'reply', ts: null, markdown: '合成对话' }], before: null, end: 1, transcriptId: 't', agentId: 'agent' }
        : { ok: true };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetch);
    const paneId = 'w1:p1';
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={liveStub()} />);
    await page.findByText('合成对话');
    const picker = page.container.querySelector('input[type=file]')!;
    fireEvent.change(picker, { target: { files: [new File(['log'], 'build.log', { type: 'text/plain' })] } });
    fireEvent.input(page.getByRole('textbox'), { target: { value: '看看这个日志' } });
    const send = page.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(fetch.mock.calls.some(([u]) => String(u).endsWith('/prompt'))).toBe(true));
    expect(uploads).toEqual([{ url: '/herdr/api/uploads?kind=file', type: 'application/octet-stream', name: 'build.log' }]);
    const [, init] = fetch.mock.calls.find(([u]) => String(u).endsWith('/prompt'))! as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ text: '看看这个日志', attachments: ['up-1'], lang: 'zh' });
  });
});

describe('AgentDetail pending inputs', () => {
  it('shows pending inputs above the composer, hides them behind ConfirmSheet, and enforces pane/transcript scope', async () => {
    stubFetch();
    const paneId = 'w1:p1';
    const live = liveStub();
    const page = render(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'working' })} live={live} />);
    await waitFor(() => expect(page.getByRole('textbox')).toBeTruthy());

    // 不同 paneId / 不同 transcriptId 的消息被忽略
    handleServerMsg({
      type: 'pending_inputs',
      paneId: 'w1:p2',
      pending: { items: [{ id: 'other', text: '别的窗格', mode: 'queue', state: 'observed' }] },
    });
    expect(page.queryByText('别的窗格')).toBeNull();

    handleServerMsg({
      type: 'pending_inputs',
      paneId,
      transcriptId: 'wrong-transcript',
      pending: { items: [{ id: 'wrong', text: '旧会话内容', mode: 'queue', state: 'observed' }] },
    });
    expect(page.queryByText('旧会话内容')).toBeNull();

    // 匹配当前 paneId 和 transcriptId 时在输入框上方展示
    handleServerMsg({
      type: 'pending_inputs',
      paneId,
      transcriptId: 'transcript',
      pending: { items: [{ id: 'ok-1', text: '接下来顺便跑一下类型检查', mode: 'steer', state: 'observed' }] },
    });
    await page.findByText('接下来顺便跑一下类型检查');
    expect(page.getByText('本轮补充')).toBeTruthy();

    // 进入等待确认（打开 ConfirmSheet）时隐藏待处理栏，恢复工作后重新显示
    screen.value = {
      paneId,
      text: 'Run tests?',
      revision: 2,
      dialog: { id: 'd1', title: '确认执行', detail: 'npm test', options: [{ key: '1', label: 'Yes', labelZh: '允许', role: 'allow' }] },
    };
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'blocked' })} live={live} />);
    await page.findByText('确认执行');
    expect(page.queryByText('接下来顺便跑一下类型检查')).toBeNull();

    screen.value = { paneId, text: '', revision: 3, dialog: null };
    page.rerender(<AgentDetail paneId={paneId} agent={summary({ paneId, status: 'working' })} live={live} />);
    await page.findByText('接下来顺便跑一下类型检查');

    // chat_reset 清空待处理栏
    handleServerMsg({ type: 'chat_reset', paneId });
    await waitFor(() => expect(page.queryByText('接下来顺便跑一下类型检查')).toBeNull());
  });
});
