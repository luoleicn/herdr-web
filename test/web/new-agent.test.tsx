// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { api, ApiError } from '../../src/web/api.js';
import { NewAgent } from '../../src/web/pages/NewAgent.js';
import { takeHandoff } from '../../src/web/launch-handoff.js';
import { lastKind, lastTab } from '../../src/web/launch-prefs.js';
import type { DirInfo, LaunchOptions, SessionItem, SessionList, WorkspaceLaunchInfo } from '../../src/shared/types.js';

const HOME = '/home/demo';
const demo: DirInfo = { path: `${HOME}/code/demo`, name: 'demo', isGitRepo: true, warning: null };
const info: WorkspaceLaunchInfo = { workspaceId: 'w1', label: 'demo', defaultDir: demo, usedDirs: [demo] };
const options: LaunchOptions = {
  home: HOME,
  agents: [
    { kind: 'claude', label: 'Claude', resumable: true },
    { kind: 'codex', label: 'Codex', resumable: true },
    { kind: 'agy', label: 'Antigravity', resumable: false },
  ],
  recentDirs: [{ ...demo, lastUsedAt: 1 }],
  workspaces: [{ workspaceId: 'w1', label: 'demo', mainDir: demo.path }],
};
const TOKEN = 'a'.repeat(64);
const item = (over: Partial<SessionItem>): SessionItem => ({
  token: TOKEN, agent: 'claude', title: '排查断线重连', cwd: demo.path, cwdName: 'demo', lastActiveAt: Date.now() - 3600_000,
  runningPaneId: null, maybeRunningPaneId: null, ...over,
});

beforeEach(() => {
  vi.spyOn(api, 'workspaceLaunch').mockResolvedValue(info);
  vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  location.hash = '';
});

describe('NewAgent', () => {
  it('starts a new task with the default directory and hands over to the chat page', async () => {
    const start = vi.spyOn(api, 'startAgent').mockResolvedValue({ paneId: 'w1:p9', state: 'ready', firstMessage: 'sent' });
    const { findByText, getByText, getByPlaceholderText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    expect(await findByText('demo 工作区')).toBeTruthy();
    expect(getByText('~/code/demo')).toBeTruthy();
    expect(getByText('启动 Claude')).toBeTruthy();
    fireEvent.click(getByText('Codex'));
    fireEvent.input(getByPlaceholderText('启动后自动发给 agent…'), { target: { value: '合成任务' } });
    fireEvent.click(getByText('启动 Codex'));
    await waitFor(() => expect(location.hash).toBe('#/agent/w1%3Ap9'));
    expect(start).toHaveBeenCalledWith('w1', { kind: 'codex', cwd: demo.path, firstMessage: '合成任务' });
    expect(takeHandoff('w1:p9')).toEqual({ notice: '已在电脑上「demo」工作区新开标签页', draft: null });
    expect(lastKind()).toBe('codex');
  });

  it('asks the remote machine for its agents, folders and sessions when the workspace lives there', async () => {
    const load = vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
    const start = vi.spyOn(api, 'startAgent').mockResolvedValue({ paneId: 'build-box~w1:p9', state: 'ready', firstMessage: 'none' });
    const { findByText } = render(<NewAgent workspaceId="build-box~w1" rootPaneId={null} />);
    expect(await findByText('demo 工作区 · build-box')).toBeTruthy();
    expect(load).toHaveBeenCalledWith('build-box');
    fireEvent.click(await findByText('启动 Claude'));
    await waitFor(() => expect(location.hash).toBe('#/agent/build-box~w1%3Ap9'));
    expect(start).toHaveBeenCalledWith('build-box~w1', { kind: 'claude', cwd: demo.path });
  });

  it('passes the new workspace shell along', async () => {
    const start = vi.spyOn(api, 'startAgent').mockResolvedValue({ paneId: 'w3:p1', state: 'ready', firstMessage: 'none' });
    const { findByText } = render(<NewAgent workspaceId="w3" rootPaneId="w3:p1" />);
    fireEvent.click(await findByText('启动 Claude'));
    await waitFor(() => expect(start).toHaveBeenCalledWith('w3', { kind: 'claude', cwd: demo.path, rootPaneId: 'w3:p1' }));
  });

  it('puts the first message back as a draft when the agent asks at startup', async () => {
    vi.spyOn(api, 'startAgent').mockResolvedValue({ paneId: 'w1:p9', state: 'blocked', firstMessage: 'draft' });
    const { findByText, getByPlaceholderText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    const button = await findByText('启动 Claude');
    fireEvent.input(getByPlaceholderText('启动后自动发给 agent…'), { target: { value: '合成任务' } });
    fireEvent.click(button);
    await waitFor(() => expect(location.hash).toBe('#/agent/w1%3Ap9'));
    expect(takeHandoff('w1:p9')?.draft).toBe('合成任务');
  });

  it('disables the start button while starting and shows the failure reason', async () => {
    let fail!: (e: unknown) => void;
    vi.spyOn(api, 'startAgent').mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const { findByText, getByText, getByPlaceholderText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    const button = await findByText('启动 Claude');
    fireEvent.input(getByPlaceholderText('启动后自动发给 agent…'), { target: { value: '合成任务' } });
    fireEvent.click(button);
    const busy = await findByText('正在启动…');
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fail(new ApiError(502, 'launch_failed', 'timeout'));
    expect(await findByText('启动失败：agent 没有在规定时间内就绪')).toBeTruthy();
    expect((getByPlaceholderText('启动后自动发给 agent…') as HTMLTextAreaElement).value).toBe('合成任务');
    expect((getByText('启动 Claude') as HTMLButtonElement).disabled).toBe(false);
  });

  it('warns about a broad default directory and lets the user change it', async () => {
    vi.mocked(api.workspaceLaunch).mockResolvedValue({ ...info, defaultDir: { path: HOME, name: 'demo', isGitRepo: false, warning: 'home' } });
    const { findByText, getByText, queryByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    expect(await findByText(/这是家目录/)).toBeTruthy();
    fireEvent.click(getByText('更换 ›'));
    expect(getByText('这个工作区用过的')).toBeTruthy();
    fireEvent.click(getByText('~/code/demo', { selector: '.picker .p' }));
    expect(queryByText(/这是家目录/)).toBeNull();
    expect(getByText('~/code/demo')).toBeTruthy();
  });

  it('lists sessions of this workspace first and opens a running one directly', async () => {
    const list: SessionList = {
      here: [item({ title: '补充分页测试', agent: 'codex', runningPaneId: 'w2:p4' }), item({})],
      other: [item({ title: '整理周报脚本', cwd: `${HOME}/code/notes`, cwdName: 'notes' })],
    };
    vi.spyOn(api, 'sessions').mockResolvedValue(list);
    const { findByText, getByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    fireEvent.click(await findByText('接着做'));
    expect(lastTab()).toBe('resume');
    expect(await findByText('这个工作区的目录')).toBeTruthy();
    expect(getByText('其他目录')).toBeTruthy();
    expect(getByText('整理周报脚本')).toBeTruthy();
    fireEvent.click(getByText('运行中'));
    expect(location.hash).toBe('#/agent/w2%3Ap4');
  });

  it('confirms before resuming and warns about an unconfirmed pane', async () => {
    vi.spyOn(api, 'sessions').mockResolvedValue({ here: [item({ maybeRunningPaneId: 'w1:p5' })], other: [] });
    vi.spyOn(api, 'sessionDetail').mockResolvedValue({ lastMessage: '合成回复' });
    const start = vi.spyOn(api, 'startAgent').mockResolvedValue({ paneId: 'w1:p9', state: 'ready', firstMessage: 'none' });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const { findByText, getByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    fireEvent.click(await findByText('恢复'));
    expect(await findByText('合成回复')).toBeTruthy();
    expect(getByText(/可能就是它/)).toBeTruthy();
    expect(getByText(/在「demo」工作区新开标签页/)).toBeTruthy();
    fireEvent.click(getByText('恢复并打开'));
    await waitFor(() => expect(start).toHaveBeenCalledWith('w1', { kind: 'claude', session: TOKEN }));
    await waitFor(() => expect(location.hash).toBe('#/agent/w1%3Ap9'));
  });

  it('opens the unconfirmed pane from the confirmation sheet', async () => {
    vi.spyOn(api, 'sessions').mockResolvedValue({ here: [item({ maybeRunningPaneId: 'w1:p5' })], other: [] });
    vi.spyOn(api, 'sessionDetail').mockResolvedValue({ lastMessage: '' });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const { findByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    fireEvent.click(await findByText('恢复'));
    fireEvent.click(await findByText('打开那个窗格'));
    expect(location.hash).toBe('#/agent/w1%3Ap5');
  });

  it('follows a running answer from the server without a handoff', async () => {
    vi.spyOn(api, 'sessions').mockResolvedValue({ here: [item({})], other: [] });
    vi.spyOn(api, 'sessionDetail').mockResolvedValue({ lastMessage: '' });
    vi.spyOn(api, 'startAgent').mockResolvedValue({ state: 'running', paneId: 'w2:p4' });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const { findByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    fireEvent.click(await findByText('恢复'));
    fireEvent.click(await findByText('恢复并打开'));
    await waitFor(() => expect(location.hash).toBe('#/agent/w2%3Ap4'));
    expect(takeHandoff('w2:p4')).toBeNull();
  });

  it('searches on the server after typing stops', async () => {
    const sessions = vi.spyOn(api, 'sessions').mockResolvedValue({ here: [], other: [] });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const { findByText, getByPlaceholderText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    expect(await findByText('最近 30 天没有可恢复的会话')).toBeTruthy();
    vi.useFakeTimers();
    fireEvent.input(getByPlaceholderText('搜索标题或目录'), { target: { value: '导' } });
    fireEvent.input(getByPlaceholderText('搜索标题或目录'), { target: { value: '导出' } });
    await vi.advanceTimersByTimeAsync(299);
    expect(sessions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(sessions).toHaveBeenCalledTimes(2);
    expect(sessions).toHaveBeenLastCalledWith('w1', '导出');
  });

  it('separates no matches from a limited search scope', async () => {
    vi.spyOn(api, 'sessions').mockResolvedValue({ here: [], other: [], truncated: true });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const page = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    await page.findByText('已加载的记录中没有可恢复的会话');
    fireEvent.input(page.getByPlaceholderText('搜索标题或目录'), { target: { value: '没有这个标题' } });
    await page.findByText('没有匹配的会话');
    expect(page.getByText('本次只搜索了部分历史会话。')).toBeTruthy();
    expect(page.queryByText('会话较多，仅显示部分结果。')).toBeNull();
  });

  it('handles a truncated list with no installed matching agent', async () => {
    vi.mocked(api.launchOptions).mockResolvedValue({ ...options, agents: [options.agents[1]!] });
    vi.spyOn(api, 'sessions').mockResolvedValue({ here: [item({})], other: [], truncated: true });
    localStorage.setItem('herdr-web:new-agent-tab', 'resume');
    const page = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    await page.findByText('已加载的记录中没有可恢复的会话');
    expect(page.getByText('本次只检查了部分历史会话。')).toBeTruthy();
  });

  it('says so when no agent is installed', async () => {
    vi.mocked(api.launchOptions).mockResolvedValue({ ...options, agents: [] });
    const { findByText, queryByText } = render(<NewAgent workspaceId="w1" rootPaneId={null} />);
    expect(await findByText('没有检测到可用的 agent')).toBeTruthy();
    expect(queryByText(/^启动 /)).toBeNull();
  });
});
