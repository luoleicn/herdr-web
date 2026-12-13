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

  const question: Dialog = {
    title: 'Which database should the app use?',
    detail: '',
    options: [
      { key: '1', label: 'Postgres', labelZh: null, role: 'other' },
      { key: '2', label: 'Type something.', labelZh: '自己输入回答', role: 'input' },
    ],
  };

  it('the typed-answer option opens the text box instead of choosing', async () => {
    const chosen: string[] = [];
    const { container, getByText } = render(
      <ConfirmSheet dialog={question} agentKind="claude" onChoose={async (k) => void chosen.push(k)} onAnswer={noop} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    fireEvent.click(getByText('自己输入回答'));
    const input = container.querySelector('textarea')!;
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('placeholder')).toBe('输入你的回答…');
    expect(chosen).toEqual([]);
  });

  it('text typed under a question answers it through the typed-answer option, on one line', async () => {
    const answered: Array<[string, string]> = [];
    let rejected = 0;
    const { container, findByText } = render(
      <ConfirmSheet dialog={question} agentKind="claude" onChoose={noop} onAnswer={async (k, t) => void answered.push([k, t])}
        onRejectWithMessage={async () => void rejected++} onOpenTerminal={() => {}} />,
    );
    const input = container.querySelector('textarea')!;
    expect(input.getAttribute('placeholder')).toBe('输入你的回答…');
    fireEvent.input(input, { target: { value: ' Green\n please ' } });
    fireEvent.click(container.querySelector('.send')!);
    await findByText('已发送，等待 agent 继续…');
    expect(answered).toEqual([['2', 'Green please']]);
    expect(rejected).toBe(0);
  });

  const fruit: Dialog = {
    title: 'Which fruits do you want?',
    detail: '←  ☐ Fruit  ✔ Submit  →',
    multiSelect: true,
    options: [
      { key: '1', label: 'Apple', labelZh: null, role: 'other', checked: false },
      { key: '2', label: 'Pear', labelZh: null, role: 'other', checked: true },
      { key: '3', label: 'Type something', labelZh: '自己输入回答', role: 'input', checked: false },
      { key: '4', label: 'Chat about this', labelZh: null, role: 'other' },
    ],
  };

  it('a multi-select question ticks boxes and submits separately', async () => {
    const chosen: string[] = [];
    const submitted: Array<string | undefined> = [];
    const { container, getByText, findByText } = render(
      <ConfirmSheet dialog={fruit} agentKind="claude" onChoose={async (k) => void chosen.push(k)} onSubmit={async (t) => void submitted.push(t)}
        onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    expect([...container.querySelectorAll('.btns .btn')].map((b) => b.textContent)).toEqual(['☐ Apple', '☑ Pear', 'Chat about this', '提交']);
    fireEvent.click(getByText('☐ Apple'));
    await waitFor(() => expect(chosen).toEqual(['1']));
    expect(container.querySelectorAll('.btns .btn')).toHaveLength(4);
    expect(container.querySelector('textarea')!.getAttribute('placeholder')).toBe('补充其他答案（可选）…');
    fireEvent.click(getByText('提交'));
    await findByText('已发送，等待 agent 继续…');
    expect(submitted).toEqual([undefined]);
  });

  it('text under a multi-select question is submitted with the ticks, from Submit or the send arrow', async () => {
    for (const button of ['提交', 'send']) {
      const submitted: Array<string | undefined> = [];
      let rejected = 0;
      const { container, getByText, findByText, unmount } = render(
        <ConfirmSheet dialog={fruit} agentKind="claude" onChoose={noop} onSubmit={async (t) => void submitted.push(t)}
          onRejectWithMessage={async () => void rejected++} onOpenTerminal={() => {}} />,
      );
      fireEvent.input(container.querySelector('textarea')!, { target: { value: ' 补充\n123 ' } });
      fireEvent.click(button === 'send' ? container.querySelector('.send')! : getByText('提交'));
      await findByText('已发送，等待 agent 继续…');
      expect(submitted).toEqual(['补充 123']);
      expect(rejected).toBe(0);
      unmount();
    }
  });

  it('a choice that did not take keeps the options and offers the terminal', async () => {
    const { ApiError } = await import('../../src/web/api.js');
    let opened = 0;
    const { container, getByText, findByText } = render(
      <ConfirmSheet dialog={question} agentKind="claude" onChoose={async () => { throw new ApiError(409, 'dialog_choice_incomplete'); }} onRejectWithMessage={noop} onOpenTerminal={() => opened++} />,
    );
    fireEvent.click(getByText('Postgres'));
    await findByText('没有选上：这道题可能要多选或输入文字，请到终端里继续');
    expect(container.querySelectorAll('.btns .btn')).toHaveLength(2);
    fireEvent.click(getByText('去终端视图处理'));
    expect(opened).toBe(1);
  });

  it('shows the options again when a sent choice is not confirmed in time', async () => {
    const { container, getByText, findByText } = render(
      <ConfirmSheet dialog={claudeDialog} agentKind="claude" sentTimeoutMs={50} onChoose={noop} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    fireEvent.click(getByText('允许'));
    await findByText('已发送，等待 agent 继续…');
    await waitFor(() => expect(container.querySelectorAll('.btns .btn')).toHaveLength(3));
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

  it('hides the extra-answer box on multi-select dialogs without an input option and normalizes tabs', async () => {
    const noInput: Dialog = {
      title: 'Pick fruits?', detail: '', multiSelect: true,
      options: [
        { key: '1', label: 'Apple', labelZh: null, role: 'other', checked: false },
        { key: '2', label: 'Pear', labelZh: null, role: 'other', checked: true },
      ],
    };
    const { container, unmount } = render(
      <ConfirmSheet dialog={noInput} agentKind="claude" onChoose={noop} onSubmit={noop} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    expect(container.querySelector('textarea')).toBeNull();
    unmount();

    const submitted: Array<string | undefined> = [];
    const withInput = render(
      <ConfirmSheet dialog={fruit} agentKind="claude" onChoose={noop} onSubmit={async (v) => void submitted.push(v)} onRejectWithMessage={noop} onOpenTerminal={() => {}} />,
    );
    fireEvent.input(withInput.container.querySelector('textarea')!, { target: { value: 'a\tb\nc' } });
    fireEvent.click(withInput.getByText('提交'));
    await withInput.findByText('已发送，等待 agent 继续…');
    expect(submitted).toEqual(['a b c']);
  });
});

describe('KeyBar', () => {
  it('keybar mapping', () => {
    const keys: string[] = [];
    const { container } = render(<KeyBar onKey={(k) => keys.push(k)} />);
    for (const b of container.querySelectorAll('button')) fireEvent.click(b);
    expect(keys).toEqual(['Esc', 'Up', 'Down', 'Backspace', 'Enter', 'CtrlC']);
  });
});
