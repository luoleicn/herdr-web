// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { DiffView } from '../../src/web/components/DiffView.js';
import { ChangesSheet } from '../../src/web/components/ChangesSheet.js';
import { ToolRow } from '../../src/web/components/ToolRow.js';
import type { ChangeGroup, ChatItem, FileDiff, TurnChanges } from '../../src/shared/types.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ROOT = '/repo/my-project';
const diff = (path: string, lines: string[], extra: Partial<FileDiff> = {}): FileDiff => ({
  path, op: 'edit', added: lines.filter((l) => l[0] === '+').length, removed: lines.filter((l) => l[0] === '-').length,
  hunks: [{ oldStart: 60, newStart: 61, lines }], ...extra,
});
const group = (why: string | null, ...edits: Array<FileDiff & { risks?: ChangeGroup['edits'][number]['risks'] }>): ChangeGroup =>
  ({ why, edits: edits.map((e) => ({ risks: [], ...e })) });

function serve(body: object | (() => Response)) {
  const f = vi.fn(async () => (typeof body === 'function' ? body() : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })));
  vi.stubGlobal('fetch', f);
  return f;
}

function changes(groups: ChangeGroup[], extra: Partial<TurnChanges> = {}): TurnChanges {
  const all = groups.flatMap((g) => g.edits);
  return {
    mode: 'changes', complete: true, cut: false, checks: [], groups,
    files: new Set(all.map((e) => e.path)).size, added: all.reduce((n, e) => n + e.added, 0), removed: all.reduce((n, e) => n + e.removed, 0), ...extra,
  };
}

describe('DiffView', () => {
  it('shows each change with its file, line and the changed part of a line', () => {
    const view = render(<DiffView diff={diff(`${ROOT}/src/app.ts`, [' a', '-const x = 1;', '+const x = 2;'])} />);
    expect(view.getByText('app.ts · 第 61 行')).toBeTruthy();
    const lines = [...view.container.querySelectorAll('.dl')];
    expect(lines.map((l) => l.className)).toEqual(['dl ctx', 'dl del', 'dl add']);
    expect([...view.container.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['1', '2']);
  });

  it('says a file is new, deleted or moved, and when the diff was cut', () => {
    expect(render(<DiffView diff={diff(`${ROOT}/n.md`, ['+x'], { op: 'add' })} />).getByText('新文件')).toBeTruthy();
    cleanup();
    const gone = render(<DiffView diff={{ path: `${ROOT}/old.md`, op: 'delete', added: 0, removed: 0, hunks: [] }} />);
    expect(gone.getByText('old.md')).toBeTruthy();
    expect(gone.getByText('已删除')).toBeTruthy();
    cleanup();
    expect(render(<DiffView diff={diff(`${ROOT}/a.ts`, ['-a', '+b'], { op: 'move', to: `${ROOT}/b.ts` })} />).getByText('移到 b.ts')).toBeTruthy();
    cleanup();
    expect(render(<DiffView diff={diff(`${ROOT}/a.ts`, ['+a'], { cut: true })} />).getByText('改动太长，只显示了前一部分')).toBeTruthy();
  });

  it('offers to ask the agent about a change', () => {
    const asked: string[] = [];
    const view = render(<DiffView diff={diff(`${ROOT}/src/app.ts`, [' a', '-b', '+B'])} cwd={ROOT} onAsk={(q) => asked.push(q)} />);
    fireEvent.click(view.getByRole('button', { name: '问 agent' }));
    expect(asked).toEqual(['关于 src/app.ts 第 61 行的这处改动：\n```diff\n-b\n+B\n```\n']);
  });
});

describe('ToolRow with a diff', () => {
  const item = (status: 'ok' | 'error'): Extract<ChatItem, { kind: 'tool' }> => ({
    kind: 'tool', id: 't1', ts: null, name: 'Edit', summary: 'Edit · app.ts', status, input: '', output: '合成输出',
    diff: [diff(`${ROOT}/src/app.ts`, ['-a', '+b', '+c'])],
  });

  it('shows the counts in the row and the diff instead of the raw input when opened', () => {
    const view = render(<ToolRow item={item('ok')} paneId="w1:p1" />);
    expect(view.getByText('+2 −1')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: /Edit · app\.ts/ }));
    expect(view.container.querySelectorAll('.dl.add')).toHaveLength(2);
    expect(view.queryByText('输入')).toBeNull();
    expect(view.queryByText('合成输出')).toBeNull();
  });

  it('still shows the output of a failed edit', () => {
    const view = render(<ToolRow item={item('error')} paneId="w1:p1" />);
    fireEvent.click(view.getByRole('button', { name: /Edit · app\.ts/ }));
    expect(view.getByText('合成输出')).toBeTruthy();
  });
});

describe('ChangesSheet', () => {
  const open = (onQuote = vi.fn(), onClose = vi.fn()) =>
    render(<ChangesSheet paneId="w1:p1" cwd={ROOT} onQuote={onQuote} onClose={onClose} />);

  it('opens a small change fully, with the checks and a summary', async () => {
    const f = serve(changes([
      group('新增草稿模块。', diff(`${ROOT}/src/drafts.ts`, ['+a', '+b'])),
      group(null, diff(`${ROOT}/src/Composer.tsx`, ['-x', '+y'])),
    ], { checks: [
      { kind: 'test', command: 'npm test', ok: true, passed: 579, failed: null },
      { kind: 'build', command: 'npm run build', ok: false, passed: null, failed: null },
    ] }));
    const view = open();
    expect(await view.findByText('2 件事 · 2 个文件 +3 −1')).toBeTruthy();
    expect(f.mock.calls[0]![0]).toBe('/herdr/api/agents/w1%3Ap1/changes');
    expect(view.getByText('✓ 测试通过 · 579 个')).toBeTruthy();
    expect(view.getByText('✗ 构建失败')).toBeTruthy();
    expect(view.getByText('新增草稿模块。')).toBeTruthy();
    // 没有说明的那件事用文件名当标题
    expect(view.getAllByText('Composer.tsx').length).toBeGreaterThan(0);
    expect(view.container.querySelectorAll('.chg[data-open="true"]')).toHaveLength(2);
    expect(view.getByText('只包含 agent 用编辑工具做的改动；用命令改的文件在「未提交」里看。')).toBeTruthy();
  });

  it('opens only the risky part of a large change, jumps to a risk and steps to the next change', async () => {
    const many = Array.from({ length: 40 }, (_, i) => `+line ${i}`);
    serve(changes([
      group('第一件', diff(`${ROOT}/src/a.ts`, many)),
      group('第二件', diff(`${ROOT}/src/b.ts`, many)),
      group('改依赖', { ...diff(`${ROOT}/package.json`, ['+"x": "1"']), risks: ['deps'] }),
    ]));
    const view = open();
    await view.findByText('3 件事 · 3 个文件 +81 −0');
    const state = () => [...view.container.querySelectorAll('.chg')].map((s) => s.getAttribute('data-open'));
    expect(state()).toEqual(['false', 'false', 'true']);
    fireEvent.click(view.getByRole('button', { name: /第一件/ }));
    expect(state()).toEqual(['true', 'false', 'true']);
    fireEvent.click(view.getByRole('button', { name: '下一件事 ↓' }));
    expect(state()).toEqual(['true', 'true', 'true']);
    fireEvent.click(view.getByRole('button', { name: /第一件/ }));
    fireEvent.click(view.getByRole('button', { name: /改依赖/ }));
    expect(state()).toEqual(['false', 'true', 'false']);
    fireEvent.click(view.getByRole('button', { name: '⚠ 改了依赖 · package.json' }));
    expect(state()).toEqual(['false', 'true', 'true']);
  });

  it('says when no tests or builds ran', async () => {
    serve(changes([group('一件', diff(`${ROOT}/a.ts`, ['+a']))]));
    expect(await open().findByText('这一轮没有跑测试或构建')).toBeTruthy();
  });

  it('puts a question or the approval into the input box', async () => {
    serve(changes([group('一件', diff(`${ROOT}/src/a.ts`, [' a', '-b', '+B']))]));
    const onQuote = vi.fn();
    const view = open(onQuote);
    fireEvent.click(await view.findByRole('button', { name: '问 agent' }));
    expect(onQuote).toHaveBeenLastCalledWith('关于 src/a.ts 第 61 行的这处改动：\n```diff\n-b\n+B\n```\n');
    fireEvent.click(view.getByRole('button', { name: '没问题：上线，提交，推送' }));
    expect(onQuote).toHaveBeenLastCalledWith('上线，提交，推送');
  });

  it('notes a partial turn and cut diffs', async () => {
    serve(changes([group('一件', diff(`${ROOT}/a.ts`, ['+a'], { cut: true }))], { complete: false, cut: true }));
    const view = open();
    expect(await view.findByText('这一轮太长，只读到了后面的部分。')).toBeTruthy();
    expect(view.getByText('改动太多，部分 diff 没有显示。')).toBeTruthy();
  });

  it('says when nothing was edited or the agent is not supported', async () => {
    serve(changes([]));
    expect(await open().findByText('这一轮没有用编辑工具改文件')).toBeTruthy();
    cleanup();
    serve({ mode: 'unsupported' });
    expect(await open().findByText('这种 agent 暂时看不了改动')).toBeTruthy();
  });

  it('retries after a failed load and closes', async () => {
    let fail = true;
    serve(() => (fail ? new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify(changes([group('一件', diff(`${ROOT}/a.ts`, ['+a']))])), { headers: { 'content-type': 'application/json' } })));
    const onClose = vi.fn();
    const view = open(vi.fn(), onClose);
    const retry = await view.findByRole('button', { name: '读取改动失败，点此重试' });
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(view.getByText('1 件事 · 1 个文件 +1 −0')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: '关闭改动' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('reads uncommitted changes only when that tab is opened, and only once', async () => {
    const edits = [
      { ...diff(`${ROOT}/src/gen.ts`, ['+made by a command']), risks: [] },
      { ...diff(`${ROOT}/.env`, [], { op: 'add' }), hunks: [], risks: ['secretFile'], hidden: 'secret' },
    ];
    const f = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/uncommitted')
      ? { mode: 'uncommitted', root: ROOT, branch: 'main', edits, files: 2, added: 1, removed: 0, cut: false, more: false }
      : changes([group('一件', diff(`${ROOT}/a.ts`, ['+a']))])), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', f);
    const onQuote = vi.fn();
    const view = open(onQuote);
    await view.findByText('1 件事 · 1 个文件 +1 −0');
    expect(f).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole('button', { name: '未提交' }));
    expect(await view.findByText('main · 2 个文件 +1 −0')).toBeTruthy();
    expect(f.mock.calls[1]![0]).toBe('/herdr/api/agents/w1%3Ap1/uncommitted');
    expect(view.getByText('made by a command')).toBeTruthy();
    expect(view.getByText('src/gen.ts')).toBeTruthy();
    expect(view.getByText('可能是密钥文件，没有显示内容')).toBeTruthy();
    // 没给内容的文件不显示「+0 −0」，根目录里的文件不重复写一遍名字
    expect([...view.container.querySelectorAll('.chg')].map((el) => [el.querySelector('.chg-n')?.textContent ?? null, el.querySelector('.chg-files')!.textContent]))
      .toEqual([['+1 −0', 'src/gen.ts'], [null, '']]);
    expect(view.getByRole('button', { name: '下一个文件 ↓' })).toBeTruthy();
    expect(view.getByRole('button', { name: '⚠ 改了密钥或凭证文件 · .env' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: '问这些改动' }));
    expect(onQuote).toHaveBeenLastCalledWith('关于未提交的改动：');
    fireEvent.click(view.getByRole('button', { name: '本轮' }));
    fireEvent.click(view.getByRole('button', { name: '未提交' }));
    expect(view.getByText('main · 2 个文件 +1 −0')).toBeTruthy();
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('says when nothing is uncommitted, the folder is not a repository or there are too many files', async () => {
    const empty = { mode: 'uncommitted', root: ROOT, branch: 'main', edits: [], files: 0, added: 0, removed: 0, cut: false, more: false };
    const openTab = async (body: object) => {
      cleanup();
      serve(body);
      return render(<ChangesSheet paneId="w1:p1" cwd={ROOT} initial="uncommitted" onClose={vi.fn()} onQuote={vi.fn()} />);
    };
    const none = await openTab(empty);
    expect(await none.findByText('没有未提交的改动。')).toBeTruthy();
    expect(none.queryByRole('button', { name: '问这些改动' })).toBeNull();
    expect(await (await openTab({ mode: 'none' })).findByText('agent 所在的目录不在 git 仓库里，看不了未提交的改动。')).toBeTruthy();
    const many = { ...empty, files: 900, added: 1, more: true, edits: [{ ...diff(`${ROOT}/a.ts`, ['+a']), risks: [] }] };
    expect(await (await openTab(many)).findByText('文件太多，只列出了前 1 个。')).toBeTruthy();
  });
});
