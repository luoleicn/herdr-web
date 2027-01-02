// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, within, act } from '@testing-library/preact';
import antigravityIcon from '../../src/web/assets/antigravity.svg';
import { AgentCard } from '../../src/web/components/AgentCard.js';
import { ConnectionBanner } from '../../src/web/components/ConnectionBanner.js';
import { AgentList } from '../../src/web/pages/AgentList.js';
import { initTheme, setSkinPreference, setThemePreference } from '../../src/web/theme.js';
import { loadDraft, saveDraft } from '../../src/web/drafts.js';
import { initLanguage, language, setLanguage } from '../../src/web/locale.js';
import { summary, snapshot } from './fixtures.js';

afterEach(() => {
  cleanup();
  setLanguage('zh');
  localStorage.removeItem('herdr-web:language');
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

  it('shows this turn for a running agent', () => {
    const now = 1_800_000_000_000;
    const turn = { steps: 23, startedAt: now - 12 * 60_000 };
    const { container } = render(
      <AgentCard agent={summary({ paneId: 'w1:p3', status: 'working', preview: 'Bash · npm test', lastActivityAt: now, turn })} now={now} />,
    );
    expect(container.querySelector('.time')!.textContent).toBe('12 分钟');
    expect(container.querySelector('.p')!.textContent).toBe('进行中 · 第 23 步 · Bash · npm test');
    cleanup();
    const plain = render(
      <AgentCard agent={summary({ paneId: 'w1:p3', status: 'working', preview: '先看一下', lastActivityAt: now - 4 * 60_000 })} now={now} />,
    );
    expect(plain.container.querySelector('.time')!.textContent).toBe('4 分钟前');
    expect(plain.container.querySelector('.p')!.textContent).toBe('进行中 · 先看一下');
  });

  it('shows 刚完成 for recentlyDone agents regardless of done/idle status', () => {
    const { container, getByText } = render(<AgentCard agent={summary({ paneId: 'w1:p4', status: 'idle', recentlyDone: true })} now={0} />);
    expect(getByText('刚完成').classList.contains('done')).toBe(true);
    expect(container.querySelector('.p')!.textContent).toMatch(/^刚完成\s*·/);
    cleanup();
    const older = render(<AgentCard agent={summary({ paneId: 'w1:p5', status: 'idle', recentlyDone: false })} now={0} />);
    expect(older.queryByText('刚完成')).toBeNull();
    expect(older.container.querySelector('.p')!.textContent).toMatch(/^空闲/);
    cleanup();
    const olderDone = render(<AgentCard agent={summary({ paneId: 'w1:p6', status: 'done', recentlyDone: false })} now={0} />);
    expect(olderDone.queryByText('刚完成')).toBeNull();
    expect(olderDone.container.querySelector('.p')!.textContent).toMatch(/^完成/);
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
    fireEvent.click(within(container.querySelector('.chips') as HTMLElement).getByText('刚完成'));
    expect(container.querySelectorAll('.item')).toHaveLength(1);
  });

  it('names the machine of remote workspaces and says why a machine shows no agents', () => {
    const data = snapshot();
    data.groups.push({
      workspaceId: 'build-box~w1', label: 'render', machine: 'build-box',
      agents: [summary({ workspaceId: 'build-box~w1', paneId: 'build-box~w1:p1', title: '渲染任务' })],
    });
    data.machines = [{ name: 'build-box', state: 'ok' }, { name: 'gpu-box', state: 'unreachable' }, { name: 'old-box', state: 'outdated' }];
    const { container, getByText, getByRole } = render(
      <AgentList snapshot={data} live="open" displayName="my-workstation" onResume={() => {}} onLogout={() => {}} />,
    );
    const headers = [...container.querySelectorAll('.ws')].map((el) => el.textContent);
    expect(headers[2]).toContain('renderbuild-box');
    expect(headers.slice(0, 2).join('')).not.toContain('build-box');
    expect(getByText('连不上这台机器')).toBeTruthy();
    expect(getByText('这台机器上的助手程序需要更新：在电脑上运行 herdr-web machine-setup old-box')).toBeTruthy();

    fireEvent.click(getByText('渲染任务'));
    expect(location.hash).toBe('#/agent/build-box~w1%3Ap1');
    fireEvent.click(getByRole('button', { name: '在 render 新建 agent' }));
    expect(location.hash).toBe('#/workspace/build-box~w1/new');

    // 筛选时也要看得到：agent 少了可能只是因为机器连不上
    fireEvent.click(within(container.querySelector('.chips') as HTMLElement).getByText('进行中'));
    expect(getByText('连不上这台机器')).toBeTruthy();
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
      fireEvent.click(getByRole('button', { name: '设置' }));
      const light = getByRole('button', { name: '浅色' });
      expect(light.querySelector('svg')).toBeTruthy();
      expect(light.textContent).toBe('');
      fireEvent.click(light);
      expect(root.dataset.theme).toBe('light');

      stopTheme();
      stopTheme = initTheme();
      expect(root.dataset.theme).toBe('light');
      fireEvent.click(getByRole('button', { name: '跟随系统' }));
      expect(root.dataset.theme).toBe('dark');

      system.matches = false;
      system.dispatchEvent(new Event('change'));
      expect(root.dataset.theme).toBe('light');
    } finally {
      stopTheme();
      setThemePreference('system');
      delete root.dataset.theme;
      delete root.dataset.skin;
      vi.unstubAllGlobals();
    }
  });

  it('offers six skins, applies them in place, and keeps the current filter, draft and color mode', () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const stop = initTheme();
    const root = document.documentElement;
    try {
      saveDraft('w1:p1', '合成草稿');
      const { getByRole, container } = render(
        <AgentList snapshot={snapshot()} live="open" displayName="workstation" onResume={() => {}} onLogout={() => {}} />,
      );
      fireEvent.click(getByRole('button', { name: /^等你/ }));
      const card = container.querySelector('.item.blocked');
      expect(card).toBeTruthy();
      fireEvent.click(getByRole('button', { name: '设置' }));
      fireEvent.click(getByRole('button', { name: '深色' }));
      const picker = within(getByRole('group', { name: '界面皮肤' }));
      const options = picker.getAllByRole('button');
      expect(options.map((button) => button.textContent)).toEqual(['经典', 'Linear', 'Gruvbox', 'Kindle', 'GitHub', 'Notion']);
      expect(picker.getByRole('button', { pressed: true })).toBe(options[0]);
      for (const button of options.slice(1)) {
        fireEvent.click(button);
        expect(picker.getByRole('button', { pressed: true })).toBe(button);
        expect(root.dataset.skin).toBe(button.textContent!.toLowerCase());
        expect(root.dataset.theme).toBe('dark');
      }
      fireEvent.click(getByRole('button', { name: 'English' }));
      expect(getByRole('group', { name: 'Skin' })).toBeTruthy();
      expect(picker.getByRole('button', { name: 'Classic', pressed: false })).toBeTruthy();
      expect(picker.getByRole('button', { name: 'Notion', pressed: true })).toBeTruthy();
      fireEvent.click(getByRole('button', { name: 'Close' }));
      expect(container.querySelectorAll('.item')).toHaveLength(1);
      expect(container.querySelector('.item.blocked')).toBe(card);
      expect(loadDraft('w1:p1')).toBe('合成草稿');
    } finally {
      saveDraft('w1:p1', '');
      stop();
      setSkinPreference('classic');
      setThemePreference('system');
      delete root.dataset.theme;
      delete root.dataset.skin;
      vi.unstubAllGlobals();
    }
  });

  it('requires an explicit second action to sign out and returns focus on cancellation', () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    let out = 0;
    const { getByLabelText, getByText, queryByText, getByRole } = render(
      <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" deviceName="我的手机" onResume={() => {}} onLogout={() => out++} />,
    );
    expect(queryByText('退出登录')).toBeNull();
    fireEvent.click(getByLabelText('设置'));
    expect(getByText('我的手机')).toBeTruthy();
    expect(queryByText(/退出后需要重新/)).toBeNull();
    fireEvent.click(getByLabelText('关闭'));
    expect(queryByText('退出登录')).toBeNull();
    fireEvent.click(getByLabelText('设置'));
    const signOut = getByText('退出登录');
    for (const dismiss of ['cancel', 'escape', 'backdrop']) {
      fireEvent.click(signOut);
      const dialog = getByRole('dialog', { name: '确定退出登录？' });
      const cancel = within(dialog).getByRole('button', { name: '取消' });
      expect(document.activeElement).toBe(cancel);
      expect(dialog.textContent).toContain('未发送的草稿');
      if (dismiss === 'cancel') fireEvent.click(cancel);
      if (dismiss === 'escape') fireEvent(dialog, new Event('cancel', { cancelable: true }));
      if (dismiss === 'backdrop') fireEvent.click(dialog);
      expect(queryByText('确认退出')).toBeNull();
      expect(document.activeElement).toBe(signOut);
      expect(out).toBe(0);
    }
    fireEvent.click(signOut);
    fireEvent.click(getByText('确认退出'));
    expect(out).toBe(1);
    expect(queryByText('退出登录')).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('switches the UI language in settings and restores it from browser storage', () => {
    const { getByRole, getByText, queryByRole } = render(
      <AgentList snapshot={snapshot()} live="open" displayName="my-workstation" onResume={() => {}} onLogout={() => {}} />,
    );
    const settings = getByRole('button', { name: '设置' });
    const header = settings.closest('.lh-actions') as HTMLElement;
    expect(within(header).getAllByRole('button')).toHaveLength(2);
    expect(getByRole('heading', { name: 'Agents' })).toBeTruthy();
    fireEvent.click(settings);
    const panel = getByRole('dialog', { name: '设置' });
    const chinese = within(panel).getByRole('button', { name: '简体中文' });
    const english = within(panel).getByRole('button', { name: 'English' });
    expect(chinese.textContent).toBe('中文');
    expect(english.textContent).toBe('English');
    // 打开时焦点在标题上，不在关闭按钮上
    expect(document.activeElement?.textContent).toBe('设置');
    expect(chinese.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(english);
    expect(getByRole('dialog', { name: 'Settings' })).toBe(panel);
    expect(getByText('my-workstation · Connected')).toBeTruthy();
    expect(getByRole('button', { name: 'New workspace' })).toBeTruthy();
    expect(getByRole('heading', { name: 'Agents' })).toBeTruthy();
    expect(document.documentElement.lang).toBe('en');

    fireEvent.click(getByRole('button', { name: 'Sign out' }));
    const confirm = getByRole('dialog', { name: 'Sign out of this device?' });
    expect(within(confirm).getByRole('button', { name: 'Sign out now' })).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(settings);
    act(() => { language.value = 'zh'; initLanguage(); });
    expect(language.value).toBe('en');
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
