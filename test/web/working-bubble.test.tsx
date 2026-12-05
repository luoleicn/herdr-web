// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/preact';
import { afterEach, expect, it } from 'vitest';
import { formatElapsed, WorkingBubble } from '../../src/web/components/WorkingBubble.js';

afterEach(cleanup);

it('formats elapsed time and shows the details that are available', () => {
  expect([45, 72, 3780].map(formatElapsed)).toEqual(['45秒', '1分12秒', '1时3分']);
  const { container, rerender } = render(<WorkingBubble activity={{ elapsedSec: null, tokens: '1.2k' }} />);
  expect(container.textContent).toBe('正在输出 · ↓ 1.2k tokens');
  rerender(<WorkingBubble activity={{ elapsedSec: 0, tokens: null }} />);
  expect(container.textContent).toBe('正在输出 · 0秒');
  rerender(<WorkingBubble activity={{ elapsedSec: null, tokens: null }} />);
  expect(container.textContent).toBe('正在输出…');
});
