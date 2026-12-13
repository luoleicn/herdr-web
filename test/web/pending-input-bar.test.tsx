// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { PendingInputBar } from '../../src/web/components/PendingInputBar.js';
import type { PendingInputs } from '../../src/shared/types.js';

afterEach(cleanup);

describe('PendingInputBar', () => {
  it('renders nothing when empty', () => {
    const empty = render(<PendingInputBar pending={null} />);
    expect(empty.container.innerHTML).toBe('');
    empty.rerender(<PendingInputBar pending={{ items: [] }} />);
    expect(empty.container.innerHTML).toBe('');
  });

  it('renders a compact single-row bar with plain text, state badge, and attachment chips', () => {
    const pending: PendingInputs = {
      items: [{
        id: 'obs-1',
        text: '**不渲染 Markdown** <script>alert(1)</script>',
        mode: 'steer',
        state: 'observed',
        attachments: [
          { kind: 'image', name: 'chart.png' },
          { kind: 'file', name: 'spec.md' },
        ],
      }],
    };
    const { container, getByText } = render(<PendingInputBar pending={pending} />);
    expect(container.querySelector('.pending-bar.single')).toBeTruthy();
    expect(getByText('本轮补充')).toBeTruthy();
    expect(getByText('**不渲染 Markdown** <script>alert(1)</script>')).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(getByText('chart.png')).toBeTruthy();
    expect(getByText('spec.md')).toBeTruthy();
  });

  it('shows submitted state label for unconfirmed mobile inputs', () => {
    const { container, getByText } = render(
      <PendingInputBar pending={{ items: [{ id: 'sub-1', text: '补个测试', mode: 'unknown', state: 'submitted' }] }} />,
    );
    expect(container.querySelector('.pending-bar.submitted')).toBeTruthy();
    expect(getByText('已提交 · 待确认')).toBeTruthy();
  });

  it('collapses multiple items to 2 by default and expands/collapses on click', () => {
    const pending: PendingInputs = {
      items: [
        { id: '1', text: '第一条补充', mode: 'steer', state: 'observed' },
        { id: '2', text: '第二条后续', mode: 'queue', state: 'observed' },
        { id: '3', text: '第三条后续', mode: 'queue', state: 'observed' },
      ],
      more: 2,
      partial: true,
    };
    const { getByRole, getByText, queryByText } = render(<PendingInputBar pending={pending} />);
    expect(getByText('待处理 5 条')).toBeTruthy();
    expect(getByText('仅显示部分')).toBeTruthy();
    expect(getByText('第一条补充')).toBeTruthy();
    expect(getByText('第二条后续')).toBeTruthy();
    expect(queryByText('第三条后续')).toBeNull();
    expect(getByText('还有 3 条')).toBeTruthy();

    const toggle = getByRole('button', { name: '展开' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(getByText('第三条后续')).toBeTruthy();
    expect(getByText('还有 2 条')).toBeTruthy();

    const collapse = getByRole('button', { name: '收起' });
    expect(collapse.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(collapse);
    expect(queryByText('第三条后续')).toBeNull();
  });
});
