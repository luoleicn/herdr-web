// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/preact';
import { api } from '../../src/web/api.js';
import { DirPicker } from '../../src/web/components/DirPicker.js';
import type { DirInfo, DirListing } from '../../src/shared/types.js';

const HOME = '/home/demo';
const demo: DirInfo = { path: `${HOME}/code/demo`, name: 'demo', isGitRepo: true, warning: null };
const plain = { path: `${HOME}/code/plain`, name: 'plain', isGitRepo: false, warning: 'not_project' as const, lastUsedAt: 1 };

function listing(path: string, over: Partial<DirListing> = {}): DirListing {
  return { path, name: path.split('/').pop() || '/', isGitRepo: false, warning: null, parent: '/home', entries: [], truncated: false, ...over };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DirPicker', () => {
  it('lists used and recent directories and picks one', () => {
    const onPick = vi.fn();
    const { getByText, container } = render(
      <DirPicker title="更换目录" home={HOME} usedDirs={[demo]} recentDirs={[plain]} value={demo.path} onPick={onPick} onClose={vi.fn()} />,
    );
    expect(getByText('这个工作区用过的')).toBeTruthy();
    expect(getByText('最近用过')).toBeTruthy();
    expect(getByText('~/code/demo')).toBeTruthy();
    expect(container.querySelector('.dir-row.on')?.textContent).toContain('demo');
    fireEvent.click(getByText('plain'));
    expect(onPick).toHaveBeenCalledWith(plain);
  });

  it('browses from home, warns about broad directories and picks the current one', async () => {
    const dirs = vi.spyOn(api, 'dirs')
      .mockResolvedValueOnce(listing(HOME, { warning: 'home', entries: [{ name: 'code', path: `${HOME}/code`, isGitRepo: false }] }))
      .mockResolvedValueOnce(listing(`${HOME}/code`, { warning: 'not_project', parent: HOME, entries: [{ name: 'demo', path: demo.path, isGitRepo: true }], truncated: true }));
    const onPick = vi.fn();
    const { getByText, findByText, queryByText } = render(
      <DirPicker title="更换目录" home={HOME} recentDirs={[]} value={null} onPick={onPick} onClose={vi.fn()} />,
    );
    fireEvent.click(getByText('浏览其他目录 ›'));
    expect(await findByText(/这是家目录/)).toBeTruthy();
    expect(dirs).toHaveBeenNthCalledWith(1, undefined, undefined);
    fireEvent.click(getByText('code'));
    expect(await findByText('git')).toBeTruthy();
    expect(getByText(/不在 git 项目里/)).toBeTruthy();
    expect(getByText('目录较多，仅显示部分结果（最多 200 个）')).toBeTruthy();
    expect(dirs).toHaveBeenNthCalledWith(2, `${HOME}/code`, undefined);
    fireEvent.click(getByText('选择 ~/code'));
    expect(onPick).toHaveBeenCalledWith({ path: `${HOME}/code`, name: 'code', isGitRepo: false, warning: 'not_project' });
    expect(queryByText('目录较多，仅显示部分结果（最多 200 个）')).toBeTruthy();
  });

  it('browses the remote machine when the workspace lives there', async () => {
    const dirs = vi.spyOn(api, 'dirs').mockResolvedValue(listing(HOME, { entries: [{ name: 'code', path: `${HOME}/code`, isGitRepo: false }] }));
    const { getByText, findByText } = render(
      <DirPicker title="更换目录" home={HOME} recentDirs={[]} value={null} machine="build-box" onPick={vi.fn()} onClose={vi.fn()} />,
    );
    fireEvent.click(getByText('浏览其他目录 ›'));
    fireEvent.click(await findByText('code'));
    expect(dirs.mock.calls).toEqual([[undefined, 'build-box'], [`${HOME}/code`, 'build-box']]);
  });

  it('sends a taken directory to its workspace', () => {
    const onTaken = vi.fn();
    const onPick = vi.fn();
    const { getByText } = render(
      <DirPicker title="t" home={HOME} recentDirs={[{ ...demo, lastUsedAt: 1 }]} taken={new Map([[demo.path, { workspaceId: 'w1', label: 'demo' }]])}
        value={null} onPick={onPick} onTaken={onTaken} onClose={vi.fn()} />,
    );
    expect(getByText('已有工作区')).toBeTruthy();
    fireEvent.click(getByText('demo'));
    expect(onTaken).toHaveBeenCalledWith('w1');
    expect(onPick).not.toHaveBeenCalled();
  });

  it('shows why browsing failed', async () => {
    const { ApiError } = await import('../../src/web/api.js');
    vi.spyOn(api, 'dirs').mockRejectedValue(new ApiError(400, 'dir_not_found'));
    const { getByText, findByText } = render(<DirPicker title="t" home={HOME} recentDirs={[]} value={null} onPick={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(getByText('浏览其他目录 ›'));
    expect(await findByText('目录不存在')).toBeTruthy();
  });
});
