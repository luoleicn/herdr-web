// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MessageBody } from '../../src/web/components/MessageBody.js';
import { AgentList } from '../../src/web/pages/AgentList.js';
import { setSkinPreference } from '../../src/web/theme.js';
import { snapshot } from './fixtures.js';

beforeEach(() => setSkinPreference('linear'));
afterEach(() => {
  cleanup();
  setSkinPreference('classic');
  vi.unstubAllGlobals();
});

it('hides empty filtered workspaces but keeps offline machines and a way back', () => {
  const data = snapshot();
  data.machines = [{ name: 'build-box', state: 'unreachable' }];
  const home = () => <AgentList snapshot={data} live="open" displayName="station" onResume={vi.fn()} onLogout={vi.fn()} />;
  const view = render(home());
  fireEvent.click(view.getByText('等你'));
  expect(view.container.querySelectorAll('.item')).toHaveLength(1);
  expect(view.queryByText('infra')).toBeNull();
  expect(view.getByText('build-box')).toBeTruthy();
  data.groups[0]!.agents = [];
  view.rerender(home());
  fireEvent.click(view.getByText('查看全部任务'));
  expect(view.getByText('infra')).toBeTruthy();
});

it('keeps code as text, sanitizes the surrounding markdown and copies the exact unwrapped source', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const code = 'const label = "<img src=x onerror=alert(1)>";\n  show(label, 10); // note';
  const markdown = ['**Example** <script>unsafe()</script>', '', '~~~ts', code, '~~~', '', '[link](javascript:alert(1))'].join('\n');
  const view = render(<MessageBody markdown={markdown} />);
  expect(view.container.querySelector('script, img, a[href]')).toBeNull();
  expect(view.container.querySelector('strong')?.textContent).toBe('Example');
  expect(view.container.querySelector('pre')?.textContent).toBe(code);
  expect(view.container.querySelector('.syntax-keyword')?.textContent).toBe('const');
  expect(view.container.querySelector('.syntax-comment')?.textContent).toBe('// note');
  const wrap = view.getByRole('button', { name: '代码自动换行' });
  fireEvent.click(wrap);
  expect(wrap.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(view.getByRole('button', { name: '复制代码' }));
  await view.findByRole('status');
  expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
  act(() => setSkinPreference('github'));
  expect(view.container.querySelector('.code-block')).toBeNull();
  expect(view.container.querySelector('pre')?.textContent?.trimEnd()).toBe(code);
});

it('bounds highlighting work while retaining long code and all subsequent blocks', () => {
  const snippet = ['~~~py', 'return 1', '~~~', ''].join('\n');
  const code = 'return ' + 'x'.repeat(12_000);
  const view = render(<MessageBody markdown={'~~~py\n' + code + '\n~~~\n\n' + snippet.repeat(16)} />);
  expect(view.container.querySelectorAll('pre')).toHaveLength(17);
  expect(view.container.querySelectorAll('.code-block')).toHaveLength(12);
  expect(view.container.querySelector('pre')?.textContent).toBe(code);
  expect(view.container.querySelector('pre')?.querySelector('span')).toBeNull();
});
