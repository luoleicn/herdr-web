// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { api, ApiError } from '../../src/web/api.js';
import { NewWorkspace } from '../../src/web/pages/NewWorkspace.js';
import type { LaunchOptions } from '../../src/shared/types.js';

const HOME = '/home/demo';
const options: LaunchOptions = {
  home: HOME,
  agents: [{ kind: 'claude', label: 'Claude', resumable: true }],
  recentDirs: [
    { path: `${HOME}/code/notes-app`, name: 'notes-app', isGitRepo: true, warning: null, lastUsedAt: 2 },
    { path: `${HOME}/code/herdr-web`, name: 'herdr-web', isGitRepo: true, warning: null, lastUsedAt: 1 },
  ],
  workspaces: [{ workspaceId: 'w1', label: 'herdr-web', mainDir: `${HOME}/code/herdr-web` }],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  location.hash = '';
});

describe('NewWorkspace', () => {
  it('fills the name from the directory and continues to new agent with the root pane', async () => {
    vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
    const create = vi.spyOn(api, 'createWorkspace').mockResolvedValue({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
    const { findByText, getByDisplayValue, getByText } = render(<NewWorkspace />);
    expect((getByText('创建，并在里面新建 agent') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await findByText('notes-app'));
    expect(getByDisplayValue('notes-app')).toBeTruthy();
    fireEvent.click(getByText('创建，并在里面新建 agent'));
    await waitFor(() => expect(location.hash).toBe('#/workspace/w3/new?root=w3%3Ap1'));
    expect(create).toHaveBeenCalledWith(`${HOME}/code/notes-app`, 'notes-app');
  });

  it('keeps an edited name and returns home after creating only the workspace', async () => {
    vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
    const create = vi.spyOn(api, 'createWorkspace').mockResolvedValue({ workspaceId: 'w3', rootPaneId: 'w3:p1' });
    const { findByText, getByDisplayValue, getByText, getByLabelText } = render(<NewWorkspace />);
    fireEvent.click(await findByText('notes-app'));
    fireEvent.input(getByLabelText('名称'), { target: { value: '笔记' } });
    fireEvent.click(getByText('herdr-web'));   // 已有工作区：跳过去，不改选择
    expect(location.hash).toBe('#/workspace/w1/new');
    location.hash = '';
    expect(getByDisplayValue('笔记')).toBeTruthy();
    fireEvent.click(getByText('只创建工作区'));
    await waitFor(() => expect(location.hash).toBe('#/'));
    expect(create).toHaveBeenCalledWith(`${HOME}/code/notes-app`, '笔记');
  });

  it('shows the reason when creation fails and keeps the form', async () => {
    vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
    vi.spyOn(api, 'createWorkspace').mockRejectedValue(new ApiError(400, 'dir_not_found'));
    const { findByText, getByText, getByDisplayValue } = render(<NewWorkspace />);
    fireEvent.click(await findByText('notes-app'));
    fireEvent.click(getByText('只创建工作区'));
    expect(await findByText('目录不存在')).toBeTruthy();
    expect(getByDisplayValue('notes-app')).toBeTruthy();
    expect(location.hash).toBe('');
  });

  it('disables the buttons while creating', async () => {
    vi.spyOn(api, 'launchOptions').mockResolvedValue(options);
    vi.spyOn(api, 'createWorkspace').mockReturnValue(new Promise(() => {}));
    const { findByText, getByText } = render(<NewWorkspace />);
    fireEvent.click(await findByText('notes-app'));
    fireEvent.click(getByText('只创建工作区'));
    expect(await findByText('正在创建…')).toBeTruthy();
    expect((getByText('正在创建…') as HTMLButtonElement).disabled).toBe(true);
  });
});
