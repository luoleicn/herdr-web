// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { ConfirmSheet } from '../../src/web/components/ConfirmSheet.js';
import { setLanguage } from '../../src/web/locale.js';
import { KeyBar } from '../../src/web/components/KeyBar.js';
import type { Dialog } from '../../src/shared/types.js';

afterEach(() => {
  cleanup();
  setLanguage('zh');
  localStorage.removeItem('herdr-web:language');
});

const claudeDialog: Dialog = {
  title: 'Do you want to proceed?',
  detail: 'rm -rf dist\nRemove build output',
  options: [
    { key: '1', label: 'Yes', labelZh: '允许', role: 'allow' },
    { key: '2', label: "Yes, and don't ask again for rm commands in /repo", labelZh: '本会话都允许', role: 'allow_session' },
    { key: '3', label: 'No, and tell Claude what to do differently', labelZh: '拒绝', role: 'deny' },
  ],
};

const noop = async () => {};

describe('ConfirmSheet', () => {
  it('sheet zh labels', async () => {
    const chosen: string[] = [];
    const { container, getByText } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="claude" onChoose={async (k) => void chosen.push(k)} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    expect([...container.querySelectorAll('.btns .btn')].map((b) => b.textContent)).toEqual(['允许', '本会话都允许', '拒绝']);
    expect(getByText('需要你确认')).toBeTruthy();
    expect(container.querySelector('.cmd')!.textContent).toContain('rm -rf dist');
    fireEvent.click(getByText('拒绝'));
    await waitFor(() => expect(chosen).toEqual(['3']));
  });

  it('preserves the scope of agent approval options in English', () => {
    setLanguage('en');
    const { getByRole, getByText } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="claude" onChoose={noop} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    expect(getByText('Review required')).toBeTruthy();
    expect(getByRole('button', { name: 'Allow' })).toBeTruthy();
    expect(getByRole('button', { name: claudeDialog.options[1]!.label })).toBeTruthy();
    expect(getByRole('button', { name: claudeDialog.options[2]!.label })).toBeTruthy();
  });

  it('hides the options after a choice until a new dialog arrives', async () => {
    const { container, getByText, findByText } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="claude" onChoose={async () => {}} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    fireEvent.click(getByText('允许'));
    await findByText('已发送，等待 agent 继续…');
    expect(container.querySelectorAll('.btns .btn')).toHaveLength(0);
  });

  it('shows dialog_changed as a refresh hint and keeps the options', async () => {
    const { ApiError } = await import('../../src/web/api.js');
    const { container, getByText, findByText } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="claude" onChoose={async () => { throw new ApiError(409, 'dialog_changed'); }} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    fireEvent.click(getByText('允许'));
    await findByText('确认内容已经变了，请看清新的内容再选');
    expect(container.querySelectorAll('.btns .btn')).toHaveLength(3);
  });

  it('sheet codex placeholder and reject message', async () => {
    const sent: string[] = [];
    const { container } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="codex" onChoose={noop} onRejectWithMessage={async (t) => void sent.push(t)} onOpenTerminal={() => {}} />,
    );
    const input = container.querySelector('textarea')!;
    expect(input.getAttribute('placeholder')).toBe('或者告诉 Codex 换个做法…');
    fireEvent.input(input, { target: { value: '改用 git clean' } });
    fireEvent.click(container.querySelector('.send')!);
    await waitFor(() => expect(sent).toEqual(['改用 git clean']));
  });

  it('sheet empty options', () => {
    let opened = 0;
    const { container, getByText } = render(
      <ConfirmSheet dialog={{ title: '需要你确认', detail: '某个界面', options: [] }} agentKind="claude" onChoose={noop} onRejectWithMessage={noop} onOpenTerminal={() => opened++} />,
    );
    expect(container.querySelectorAll('.btns .btn')).toHaveLength(0);
    fireEvent.click(getByText('去终端视图处理'));
    expect(opened).toBe(1);
  });
});

describe('KeyBar', () => {
  it('keybar mapping', () => {
    const keys: string[] = [];
    const { container } = render(<KeyBar onKey={(k) => keys.push(k)} />);
    for (const b of container.querySelectorAll('button')) fireEvent.click(b);
    expect(keys).toEqual(['Esc', 'Up', 'Down', 'Enter', '1', '2', '3', 'CtrlC']);
  });
});
