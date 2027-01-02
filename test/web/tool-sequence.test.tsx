// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../src/shared/types.js';
import { ChatView } from '../../src/web/components/ChatView.js';
import { groupTools } from '../../src/web/components/ToolRow.js';
import { setSkinPreference, SKINS } from '../../src/web/theme.js';

afterEach(() => {
  cleanup();
  setSkinPreference('classic');
});

const steps = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: 'read-' + i, ts: i, kind: 'tool' as const, name: 'Read', status: 'ok' as const, summary: 'step ' + i,
  input: 'input ' + i, output: 'output ' + i,
}));
const chat = (items: ChatItem[]) => <ChatView paneId="sample" before={null} items={items} settled needsInput onLoadOlder={vi.fn()} />;

it.each(SKINS)('folds successful steps in %s while keeping errors, edits and approval visible', (skin) => {
  setSkinPreference(skin);
  const tool = steps(1)[0]!;
  const items: ChatItem[] = [
    ...steps(8),
    { ...tool, id: 'fail', status: 'error', summary: 'failure' },
    { ...tool, id: 'edit', name: 'Edit', summary: 'edit' },
    { ...tool, id: 'blocked', status: 'pending', summary: 'approval' },
  ];
  const view = render(chat(items));
  expect(view.queryByText('step 5')).toBeNull();
  for (const label of ['step 6', 'step 7', 'failure', 'edit', 'approval', '等你确认']) expect(view.getByText(label)).toBeTruthy();
  fireEvent.click(view.getByText('step 6'));
  expect(view.getByText('output 6')).toBeTruthy();
  expect(view.queryByText('step 5')).toBeNull();
  fireEvent.click(view.getByText('展开'));
  expect(view.getByText('step 5')).toBeTruthy();
  fireEvent.click(view.getByText('收起'));
  expect(view.getByText('output 6')).toBeTruthy();
  expect(view.container.querySelectorAll('.tool')).toHaveLength(5);
});

it('keeps an inspected step open when more tools arrive and preserves the turn end', () => {
  const view = render(chat(steps(4)));
  fireEvent.click(view.getByText('step 1'));
  view.rerender(chat(steps(8)));
  expect(view.getByText('output 1')).toBeTruthy();
  expect(view.container.querySelectorAll('.turn-end')).toHaveLength(1);
});

it('keeps expansion and tool details across skin changes without switching the chat', () => {
  const view = render(chat(steps(6)));
  const toggle = view.getByRole('button', { name: /前 4 步已完成/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  fireEvent.click(view.getByText('step 0'));
  for (const skin of SKINS) {
    act(() => setSkinPreference(skin));
    expect(view.getByRole('button', { name: /前 4 步已完成/ })).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(view.getByText('output 0')).toBeTruthy();
  }
  fireEvent.click(toggle);
  expect(view.container.querySelectorAll('.tool')).toHaveLength(2);
  expect(view.queryByText('output 0')).toBeNull();
});

it('starts at six consecutive steps and never merges across message or attachment boundaries', () => {
  const view = render(chat(steps(5)));
  expect(view.container.querySelector('.tool-fold')).toBeNull();
  view.rerender(chat(steps(6)));
  expect(view.container.querySelectorAll('.tool')).toHaveLength(2);
  const tool = steps(1)[0]!;
  const boundaries: ChatItem[] = [
    { kind: 'assistant', id: 'reply', markdown: 'Summary', ts: 1 },
    { ...tool, status: 'unavailable' },
    { ...tool, resultOnly: true },
    { ...tool, diff: [{ path: 'sample.ts', op: 'edit', added: 1, removed: 0, hunks: [] }] },
    { ...tool, files: [{ name: 'sample.txt' }] },
  ];
  for (const item of boundaries) {
    const rows = groupTools([...steps(4), item, ...steps(3)]);
    expect(rows.map(r => r.kind)).toEqual(['sequence', item.kind, 'sequence']);
    expect(rows[1]).toBe(item);
  }
});
