// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/preact';
import { setSkinPreference } from '../../src/web/theme.js';
import { AgentList, type HomePosition } from '../../src/web/pages/AgentList.js';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { ChatView } from '../../src/web/components/ChatView.js';
import { api } from '../../src/web/api.js';
import { summary } from './fixtures.js';
import type { AgentsSnapshot, ChatItem } from '../../src/shared/types.js';

beforeEach(() => setSkinPreference('ios'));
afterEach(() => {
  cleanup();
  setSkinPreference('classic');
  location.hash = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function inbox(): AgentsSnapshot {
  return {
    displayName: 'desktop', herdr: 'ok',
    machines: [{ name: 'lab', state: 'ok' }, { name: 'demo', state: 'unreachable' }],
    groups: [
      { workspaceId: 'w1', label: 'app', agents: [
        summary({ paneId: 'w1:p1', status: 'blocked', title: '本机任务', preview: 'npm test', lastActivityAt: 200 }),
      ] },
      { workspaceId: 'w2', label: 'empty', agents: [] },
      { workspaceId: 'lab~w1', label: 'app', machine: 'lab', agents: [
        summary({ paneId: 'lab~w1:p1', workspaceId: 'lab~w1', status: 'blocked', title: '远程任务', preview: 'npm run check', lastActivityAt: 100 }),
      ] },
    ],
  };
}

function home(snapshot: AgentsSnapshot, position?: HomePosition) {
  return <AgentList snapshot={snapshot} displayName={snapshot.displayName} position={position}
    live="open" onLogout={() => {}} onResume={() => {}} />;
}

describe('iOS inbox', () => {
  it('shows the oldest known request once, names the machine and navigates without approving', () => {
    const keys = vi.spyOn(api, 'keys');
    const data = inbox();
    data.groups[0]!.agents[0]!.lastActivityAt = null;
    const ui = render(home(data));
    const card = ui.container.querySelector<HTMLButtonElement>('.attention-open')!;
    expect(card.textContent).toContain('远程任务');
    expect(card.textContent).toContain('lab');
    expect(ui.getAllByText('npm run check')).toHaveLength(1);
    expect(ui.container.querySelectorAll('.item')).toHaveLength(2);
    expect(ui.container.querySelector('.item.summarized')?.textContent).toContain('远程任务');
    fireEvent.click(card);
    expect(location.hash).toBe('#/agent/lab~w1%3Ap1');
    expect(keys).not.toHaveBeenCalled();
  });

  it('filters all pending requests, preserves machine problems and restores the saved filter on return', () => {
    const data = inbox();
    const pos: HomePosition = { filter: 'all', top: 0 };
    const ui = render(home(data, pos));
    fireEvent.click(ui.getByRole('button', { name: '另有 1 项' }));
    expect(ui.container.querySelector('.attention')).toBeNull();
    expect(ui.queryByText('empty')).toBeNull();
    expect(ui.getByText('连不上这台机器')).toBeTruthy();
    expect(ui.getByText('npm run check')).toBeTruthy();
    ui.unmount();
    const returned = render(home(data, pos));
    const chips = within(returned.container.querySelector<HTMLElement>('.chips')!);
    expect(chips.getByRole('button', { pressed: true }).textContent).toContain('等你');
    data.groups.forEach(group => { group.agents = []; });
    returned.rerender(home(data, pos));
    expect(returned.getByText('暂无匹配的任务')).toBeTruthy();
    fireEvent.click(chips.getByText('全部'));
    expect(returned.getByText('empty')).toBeTruthy();
    expect(returned.container.querySelector('.attention')).toBeNull();
  });

  it('does not retarget a pressed card or insert a card into a scrolled list', () => {
    vi.useFakeTimers();
    const ui = render(home(inbox()));
    const pressed = ui.container.querySelector<HTMLButtonElement>('.attention-open')!;
    fireEvent.pointerDown(pressed);
    const next = inbox();
    next.groups[2]!.agents = [];
    ui.rerender(home(next));
    expect(pressed.disabled).toBe(true);
    expect(pressed.textContent).toContain('远程任务');
    fireEvent.pointerUp(pressed);
    fireEvent.click(pressed);
    expect(location.hash).toBe('');
    act(() => vi.advanceTimersByTime(250));
    expect(ui.container.querySelector('.attention-open')?.textContent).toContain('本机任务');
    const noTasks = { ...next, groups: [] };
    ui.rerender(home(noTasks));
    vi.stubGlobal('scrollY', 140);
    fireEvent.scroll(window);
    ui.rerender(home(inbox()));
    expect(ui.container.querySelector('.attention')).toBeNull();
    expect(ui.container.querySelector('[data-collapsed]')).toBeTruthy();
    vi.stubGlobal('scrollY', 0);
    fireEvent.scroll(window);
    act(() => vi.advanceTimersByTime(250));
    expect(ui.container.querySelector('.attention')).toBeTruthy();
  });
});

describe('iOS conversation', () => {
  it('labels one response per turn, retains failures, and opens the actual tool detail', () => {
    const tool = { kind: 'tool', ts: 10, name: 'Read', input: 'sample.ts', summary: 'sample.ts', output: 'example', status: 'ok' } as const;
    const items: ChatItem[] = [
      { kind: 'user', text: '第一轮', id: 'a', ts: 1 },
      { ...tool, id: 'b' },
      { ...tool, id: 'c', name: 'Bash', summary: 'npm test', status: 'error' },
      { kind: 'assistant', id: 'd', ts: 15, markdown: '合成回复' },
      { kind: 'user', text: '第二轮', id: 'e', ts: 20 },
      { ...tool, id: 'f', status: 'pending' },
    ];
    const ui = render(<ChatView paneId="w1:p1" speaker="claude" items={items} before={null} needsInput onLoadOlder={async () => {}} />);
    expect(ui.container.querySelectorAll('.reply-heading')).toHaveLength(2);
    expect(ui.container.querySelector('.tool.error .tool-label')?.textContent).toBe('执行');
    expect(ui.getByText('等你确认')).toBeTruthy();
    fireEvent.click(within(ui.container.querySelector<HTMLElement>('.tool.ok')!).getByText('读取'));
    expect(ui.getByText('example')).toBeTruthy();
  });

  it('tracks the visible keyboard viewport, ignores zoom and removes listeners on exit', async () => {
    const vv = Object.assign(new EventTarget(), { height: 432, offsetTop: 17, scale: 1 });
    vi.stubGlobal('visualViewport', vv);
    const remove = vi.spyOn(vv, 'removeEventListener');
    const paneId = 'w1:p1';
    const live = { watch: vi.fn(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() };
    vi.spyOn(api, 'chat').mockResolvedValue({ mode: 'chat', agentId: 'example', transcriptId: 'demo', before: null, end: 4, items: [] });
    const ui = render(<AgentDetail paneId={paneId} agent={summary({ paneId })} live={live} />);
    await ui.findByRole('textbox');
    const el = ui.container.querySelector<HTMLElement>('.detail')!;
    expect(el.style.getPropertyValue('--visible-height')).toBe('432px');
    expect(el.style.getPropertyValue('--visible-top')).toBe('17px');
    vv.scale = 2;
    vv.dispatchEvent(new Event('resize'));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(el.style.getPropertyValue('--visible-height')).toBe('');
    ui.unmount();
    expect(remove.mock.calls.map(([name]) => name)).toEqual(['resize', 'scroll']);
  });
});
