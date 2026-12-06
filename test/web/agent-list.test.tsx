// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, within } from '@testing-library/preact';
import antigravityIcon from '../../src/web/assets/antigravity.svg';
import { AgentCard } from '../../src/web/components/AgentCard.js';
import { ConnectionBanner } from '../../src/web/components/ConnectionBanner.js';
import { AgentList } from '../../src/web/pages/AgentList.js';
import { initTheme, setThemePreference } from '../../src/web/theme.js';
import { summary, snapshot } from './fixtures.js';

afterEach(() => {
  cleanup();
  location.hash = '';
});

describe('agent list ui', () => {
  it('renders card', () => {
    const { container, getByText } = render(
      <AgentCard agent={summary({ paneId: 'w1:p1', status: 'blocked', preview: '想运行 rm -rf dist' })} now={Date.now()} />,
    );
    const card = container.querySelector('.item')!;
    expect(card.classList.contains('blocked')).toBe(true);
    expect(card.textContent).toContain('等你确认 · 想运行 rm -rf dist');
    fireEvent.click(getByText('修复登录页布局错位'));
    expect(location.hash).toBe('#/agent/w1%3Ap1');
  });

  it('unseen dot', () => {
    const { container } = render(<AgentCard agent={summary({ paneId: 'w1:p4', status: 'done', unseen: true })} now={0} />);
    expect(container.querySelector('.item')!.classList.contains('unseen')).toBe(true);
  });

  it('renders the Antigravity CLI icon for agy', () => {
    const { getByRole } = render(<AgentCard agent={summary({ paneId: 'w1:p6', kind: 'agy' })} now={0} />);
    expect(getByRole('img', { name: 'Antigravity CLI' }).getAttribute('src')).toBe(antigravityIcon);
  });

  it('banner states', () => {
    const cases: Array<[Parameters<typeof ConnectionBanner>[0], string]> = [
      [{ live: 'open', herdr: 'ok', displayName: 'my-workstation', onResume: () => {} }, 'my-workstation · 已连接'],
      [{ live: 'offline', herdr: 'ok', displayName: 'x', onResume: () => {} }, '电脑离线'],
      [{ live: 'paused', herdr: 'ok', displayName: 'x', onResume: () => {} }, '已暂停，点一下继续'],
      [{ live: 'open', herdr: 'incompatible', displayName: 'x', onResume: () => {} }, 'herdr 版本不兼容'],
      [{ live: 'open', herdr: 'unavailable', displayName: 'x', onResume: () => {} }, 'herdr 没有运行'],
    ];
    for (const [props, text] of cases) {
      const { container } = render(<ConnectionBanner {...props} />);
      expect(container.textContent).toBe(text);
      cleanup();
    }
  });

  it('paused banner resumes on tap', () => {
    let resumed = 0;
    const { getByText } = render(
      <ConnectionBanner live="paused" herdr="ok" displayName="x" onResume={() => resumed++} />,
    );
    fireEvent.click(getByText('已暂停，点一下继续'));
    expect(resumed).toBe(1);
  });

  it('list groups, filters and empty workspace', () => {
    const { container } = render(
      <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" onResume={() => {}} onLogout={() => {}} />,
    );
    expect(container.querySelectorAll('.item')).toHaveLength(5);
    expect(container.textContent).toContain('没有 agent');
    fireEvent.click(within(container.querySelector('.chips') as HTMLElement).getByText('进行中'));
    expect(container.querySelectorAll('.item')).toHaveLength(2);
  });

  it('follows the system until a theme is chosen and restores the saved choice', () => {
    const system = Object.assign(new EventTarget(), { matches: true });
    vi.stubGlobal('matchMedia', () => system);
    const root = document.documentElement;
    let stopTheme = initTheme();
    try {
      const { getByRole } = render(
        <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" onResume={() => {}} onLogout={() => {}} />,
      );
      expect(root.dataset.theme).toBe('dark');
      fireEvent.click(getByRole('button', { name: '显示主题（跟随系统）' }));
      fireEvent.click(getByRole('button', { name: '浅色' }));
      expect(root.dataset.theme).toBe('light');

      stopTheme();
      stopTheme = initTheme();
      expect(root.dataset.theme).toBe('light');
      fireEvent.click(getByRole('button', { name: '显示主题（浅色）' }));
      fireEvent.click(getByRole('button', { name: '跟随系统' }));
      expect(root.dataset.theme).toBe('dark');

      system.matches = false;
      system.dispatchEvent(new Event('change'));
      expect(root.dataset.theme).toBe('light');
    } finally {
      stopTheme();
      setThemePreference('system');
      delete root.dataset.theme;
      vi.unstubAllGlobals();
    }
  });

  it('account menu logs out without window.confirm', () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    let out = 0;
    const { container, getByLabelText, getByText, queryByText } = render(
      <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" deviceName="我的手机" onResume={() => {}} onLogout={() => out++} />,
    );
    expect(queryByText('退出登录')).toBeNull();
    fireEvent.click(getByLabelText('账户'));
    expect(container.textContent).toContain('已登录：我的手机');
    fireEvent.click(getByText('取消'));
    expect(queryByText('退出登录')).toBeNull();
    fireEvent.click(getByLabelText('账户'));
    fireEvent.click(getByText('退出登录'));
    expect(out).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('opens new workspace from the header and new agent from a workspace', () => {
    const { getByLabelText } = render(
      <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" onResume={() => {}} onLogout={() => {}} />,
    );
    fireEvent.click(getByLabelText('新建工作区'));
    expect(location.hash).toBe('#/new-workspace');
    fireEvent.click(getByLabelText('在 my-project 新建 agent'));
    expect(location.hash).toBe('#/workspace/w1/new');
    fireEvent.click(getByLabelText('在 infra 新建 agent'));
    expect(location.hash).toBe('#/workspace/w2/new');
  });
});
