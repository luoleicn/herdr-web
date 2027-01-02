// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { ToolRow, ToolDetailCache } from '../../src/web/components/ToolRow.js';
import { api, ApiError } from '../../src/web/api.js';
import { setSkinPreference } from '../../src/web/theme.js';

afterEach(() => { cleanup(); setSkinPreference('classic'); vi.restoreAllMocks(); });

const tool = (detailToken: string) => ({
  kind: 'tool' as const, id: 'tool', ts: null, name: 'Bash', status: 'ok' as const, summary: 'Run',
  input: '', output: null, detailToken,
});

it('uses original and revised line numbers in Linear and keeps unknown locations unnumbered', () => {
  setSkinPreference('linear');
  const page = render(<ToolRow paneId="p" item={{
    ...tool(''), name: 'Edit', summary: 'Edit · sample.ts',
    diff: [{ path: 'sample.ts', op: 'edit', added: 2, removed: 1, hunks: [
      { oldStart: 7, newStart: 12, lines: [' a', '-b', '+c', ' d'] },
      { oldStart: null, newStart: null, lines: ['+text'] },
    ] }],
  }} />);
  expect(page.getByText('编辑')).toBeTruthy();
  fireEvent.click(page.getByRole('button'));
  const lines = () => [...page.container.querySelectorAll<HTMLElement>('.dl')].map(el => el.dataset.line);
  expect(lines()).toEqual(['12', '8', '13', '14', undefined]);
  act(() => setSkinPreference('notion'));
  expect(page.getByText('Edit · sample.ts')).toBeTruthy();
  expect(lines()).toEqual(Array(5).fill(undefined));
});

it('requests details only on expansion and caches them within this view', async () => {
  const get = vi.spyOn(api, 'tool').mockResolvedValue({ input: 'ls', output: 'fixture output' });
  const cache = new ToolDetailCache();
  const page = render(<ToolRow paneId="p" item={tool('first')} cache={cache} />);
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(page.getByText('Run'));
  await page.findByText('fixture output');
  fireEvent.click(page.getByText('Run'));
  fireEvent.click(page.getByText('Run'));
  expect(page.getByText('fixture output')).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('p', 'first', expect.any(AbortSignal));
});

it('aborts stale loads on live replacement, ignoring a late response', async () => {
  let finish!: () => void;
  const get = vi.spyOn(api, 'tool')
    .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ input: '', output: 'old' }); }))
    .mockResolvedValue({ input: '', output: 'new' });
  const page = render(<ToolRow paneId="p" item={tool('first')} />);
  fireEvent.click(page.getByText('Run'));
  page.rerender(<ToolRow paneId="p" item={tool('next')} />);
  expect(get.mock.calls[0]![2].aborted).toBe(true);
  await page.findByText('new');
  await act(async () => finish());
  expect(page.queryByText('old')).toBeNull();
  expect(page.getByText('new')).toBeTruthy();
});

it('offers manual retry after a network error and reload after a session change', async () => {
  const reload = vi.fn();
  vi.spyOn(api, 'tool').mockRejectedValueOnce(new Error('offline')).mockRejectedValue(new ApiError(409, 'transcript_changed'));
  const page = render(<ToolRow paneId="p" item={tool('first')} onReload={reload} />);
  fireEvent.click(page.getByText('Run'));
  fireEvent.click(await page.findByText('加载失败，点此重试'));
  fireEvent.click(await page.findByText(/对话记录已变化/));
  expect(reload).toHaveBeenCalledTimes(1);
});

it('caps the number and total size of cached details', () => {
  const cache = new ToolDetailCache();
  for (let i = 0; i < 17; i++) cache.put(String(i), { input: 'small', output: null });
  expect(cache.get('0')).toBeUndefined();
  expect(cache.get('1')).toBeDefined();
  for (let i = 0; i < 4; i++) cache.put('large' + i, { input: '合'.repeat(30000), output: null });
  expect(cache.get('large0')).toBeUndefined();
  expect(cache.get('large3')).toBeDefined();
});
