// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, within } from '@testing-library/preact';
import { AgentCard } from '../../src/web/components/AgentCard.js';
import { ConnectionBanner } from '../../src/web/components/ConnectionBanner.js';
import { AgentList } from '../../src/web/pages/AgentList.js';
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
});
