// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { act, render, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { Composer } from '../../src/web/components/Composer.js';
import { ApiError } from '../../src/web/api.js';
import { loadDraft, saveDraft } from '../../src/web/drafts.js';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('Composer', () => {
  it('shows interrupt while working', async () => {
    let interrupted = 0;
    const { getByText } = render(
      <Composer placeholder="给 Claude 发消息…" working onSend={async () => {}} onInterrupt={async () => void interrupted++} />,
    );
    fireEvent.click(getByText('■ 中断'));
    await waitFor(() => expect(interrupted).toBe(1));
  });

  it('no interrupt when idle', () => {
    const { queryByText } = render(
      <Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} />,
    );
    expect(queryByText('■ 中断')).toBeNull();
  });

  it('clears after send', async () => {
    const sent: string[] = [];
    const { container } = render(
      <Composer placeholder="x" working={false} onSend={async (t) => void sent.push(t)} onInterrupt={async () => {}} />,
    );
    const input = container.querySelector('textarea')!;
    fireEvent.input(input, { target: { value: '继续' } });
    fireEvent.click(container.querySelector('.send')!);
    await waitFor(() => expect(sent).toEqual(['继续']));
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('keeps text on blocked error', async () => {
    const { container, findByText } = render(
      <Composer
        placeholder="x"
        working={false}
        onSend={async () => {
          throw new ApiError(409, 'agent_blocked');
        }}
        onInterrupt={async () => {}}
      />,
    );
    const input = container.querySelector('textarea')!;
    fireEvent.input(input, { target: { value: '继续' } });
    fireEvent.click(container.querySelector('.send')!);
    await findByText('agent 在等你确认，先处理上面的确认卡片');
    expect(input.value).toBe('继续');
  });

  it('starts with the initial text', () => {
    const { getByRole } = render(
      <Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} initialText="合成草稿" />,
    );
    expect((getByRole('textbox') as HTMLTextAreaElement).value).toBe('合成草稿');
  });

  it('adds quoted text after what you already typed, once', () => {
    let used = 0;
    const props = { placeholder: 'x', working: false, onSend: async () => {}, onInterrupt: async () => {}, onInserted: () => void used++ };
    const page = render(<Composer {...props} />);
    const input = page.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.input(input, { target: { value: '我的问题' } });
    page.rerender(<Composer {...props} insert={{ text: '关于 a.ts 的这处改动：', n: 1 }} />);
    expect(input.value).toBe('我的问题\n\n关于 a.ts 的这处改动：');
    expect(used).toBe(1);
    page.rerender(<Composer {...props} />);
    page.rerender(<Composer {...props} insert={{ text: '上线，提交，推送', n: 1 }} />);
    expect(input.value).toBe('我的问题\n\n关于 a.ts 的这处改动：\n\n上线，提交，推送');
  });

  describe('unsent drafts', () => {
    it('keeps edits made while a previous send is waiting for acknowledgement', async () => {
      let finish!: () => void;
      const page = render(<Composer placeholder="x" working={false} draftKey="p" onSend={() => new Promise<void>((r) => { finish = r; })} onInterrupt={async () => {}} />);
      const input = page.getByRole('textbox') as HTMLTextAreaElement;
      fireEvent.input(input, { target: { value: '第一条' } });
      fireEvent.click(page.container.querySelector('.send')!);
      fireEvent.input(input, { target: { value: '下一条' } });
      await act(async () => { finish(); });
      expect(input.value).toBe('下一条');
      expect(loadDraft('p')).toBe('下一条');
    });

    it('restores the unsent text for its agent and saves what you type', () => {
      saveDraft('w1:p1', '上次没发的合成草稿');
      const first = render(<Composer placeholder="x" working={false} draftKey="w1:p1" onSend={async () => {}} onInterrupt={async () => {}} />);
      const input = first.getByRole('textbox') as HTMLTextAreaElement;
      expect(input.value).toBe('上次没发的合成草稿');
      fireEvent.input(input, { target: { value: '改过的合成草稿' } });
      first.unmount();
      const again = render(<Composer placeholder="x" working={false} draftKey="w1:p1" onSend={async () => {}} onInterrupt={async () => {}} />);
      expect((again.getByRole('textbox') as HTMLTextAreaElement).value).toBe('改过的合成草稿');
      expect(loadDraft('w1:p2')).toBe('');
    });

    it('forgets the draft once the message is sent, even if the box closed while sending', async () => {
      let finish!: () => void;
      const page = render(
        <Composer placeholder="x" working={false} draftKey="w1:p1" onSend={() => new Promise<void>((r) => { finish = r; })} onInterrupt={async () => {}} />,
      );
      fireEvent.input(page.getByRole('textbox'), { target: { value: '合成消息' } });
      fireEvent.click(page.container.querySelector('.send')!);
      page.unmount();
      expect(loadDraft('w1:p1')).toBe('合成消息');
      finish();
      await waitFor(() => expect(loadDraft('w1:p1')).toBe(''));
    });

    it('keeps the draft when sending fails', async () => {
      const page = render(
        <Composer placeholder="x" working={false} draftKey="w1:p1" onSend={async () => { throw new ApiError(409, 'agent_blocked'); }} onInterrupt={async () => {}} />,
      );
      fireEvent.input(page.getByRole('textbox'), { target: { value: '合成消息' } });
      fireEvent.click(page.container.querySelector('.send')!);
      await page.findByRole('alert');
      expect(loadDraft('w1:p1')).toBe('合成消息');
    });

    it('shows the launch text instead of a saved draft and saves it in its place', () => {
      saveDraft('w1:p1', '旧的合成草稿');
      const page = render(
        <Composer placeholder="x" working={false} draftKey="w1:p1" initialText="启动时的合成消息" onSend={async () => {}} onInterrupt={async () => {}} />,
      );
      expect((page.getByRole('textbox') as HTMLTextAreaElement).value).toBe('启动时的合成消息');
      expect(loadDraft('w1:p1')).toBe('启动时的合成消息');
    });
  });

  describe('attachments', () => {
    type Upload = NonNullable<Parameters<typeof Composer>[0]['onUpload']>;
    const file = (name: string) => new File(['合成内容'], name, { type: 'text/plain' });
    const pick = (container: HTMLElement, ...files: File[]) =>
      fireEvent.change(container.querySelector('input[type=file]')!, { target: { files } });
    const deferred = () => {
      let resolve!: (v: { id: string; name: string }) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<{ id: string; name: string }>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    it('does not upload files that finish preparing after unmount', async () => {
      let finish!: () => void;
      const started: string[] = [];
      const page = render(<Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}}
        onUpload={async (_, o) => { started.push(o.name); return { id: 'up', name: o.name }; }}
        prepareFile={(f) => new Promise((resolve) => { finish = () => resolve({ blob: f, name: f.name, kind: 'file' }); })} />);
      pick(page.container, file('example.txt'));
      page.unmount();
      await act(async () => { finish(); });
      expect(started).toEqual([]);
    });

    it('has no plus button unless the page can upload', () => {
      const { queryByRole } = render(<Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} />);
      expect(queryByRole('button', { name: '添加图片或文件' })).toBeNull();
    });

    it('uploads picked files with progress and sends their ids, even without text', async () => {
      const sent: Array<[string, string[]]> = [];
      const pending = deferred();
      let progress!: (f: number) => void;
      const onUpload: Upload = (_blob, opts) => { progress = opts.onProgress; return pending.promise; };
      const { container, getByRole, findByText } = render(
        <Composer placeholder="x" working={false} onSend={async (t, ids) => void sent.push([t, ids ?? []])} onInterrupt={async () => {}} onUpload={onUpload} />,
      );
      expect(getByRole('button', { name: '添加图片或文件' })).toBeTruthy();
      pick(container, file('build.log'));
      await findByText('build.log');
      progress(0.7);
      await findByText('70%');
      const sendButton = container.querySelector('.send') as HTMLButtonElement;
      expect(sendButton.disabled).toBe(true);
      pending.resolve({ id: 'up-1', name: 'build.log' });
      await waitFor(() => expect(sendButton.disabled).toBe(false));
      fireEvent.click(sendButton);
      await waitFor(() => expect(sent).toEqual([['', ['up-1']]]));
      await waitFor(() => expect(container.querySelector('.attach-item')).toBeNull());
    });

    it('hides the plus button while the agent runs, but keeps a file that was already being picked', async () => {
      const onUpload: Upload = async () => ({ id: 'up-4', name: 'late.txt' });
      const props = { placeholder: 'x', onSend: async () => {}, onInterrupt: async () => {}, onUpload };
      const view = render(<Composer {...props} working={false} />);
      expect(view.getByRole('button', { name: '添加图片或文件' })).toBeTruthy();
      view.rerender(<Composer {...props} working />);
      expect(view.queryByRole('button', { name: '添加图片或文件' })).toBeNull();
      expect(view.getByText('■ 中断')).toBeTruthy();
      pick(view.container, file('late.txt'));
      await view.findByText('late.txt');
    });

    it('lets a pending upload be removed, which cancels it', async () => {
      let signal!: AbortSignal;
      const onUpload: Upload = (_blob, opts) => { signal = opts.signal; return new Promise(() => {}); };
      const { container, getByRole, findByText, queryByText } = render(
        <Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} onUpload={onUpload} />,
      );
      pick(container, file('a.txt'));
      await findByText('a.txt');
      fireEvent.click(getByRole('button', { name: '移除 a.txt' }));
      expect(queryByText('a.txt')).toBeNull();
      expect(signal.aborted).toBe(true);
    });

    it('keeps at most four attachments and uploads two at a time', async () => {
      const started: string[] = [];
      const onUpload: Upload = (_blob, opts) => { started.push(opts.name); return new Promise(() => {}); };
      const { container, findByText } = render(
        <Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} onUpload={onUpload} />,
      );
      pick(container, file('1.txt'), file('2.txt'), file('3.txt'), file('4.txt'), file('5.txt'));
      await findByText('一条消息最多 4 个附件');
      await waitFor(() => expect(container.querySelectorAll('.attach-item')).toHaveLength(4));
      expect(started).toEqual(['1.txt', '2.txt']);
    });

    it('retries a failed upload', async () => {
      let calls = 0;
      const onUpload: Upload = async () => {
        calls++;
        if (calls === 1) throw new Error('offline');
        return { id: 'up-2', name: 'b.txt' };
      };
      const { container, findByRole } = render(
        <Composer placeholder="x" working={false} onSend={async () => {}} onInterrupt={async () => {}} onUpload={onUpload} />,
      );
      pick(container, file('b.txt'));
      fireEvent.click(await findByRole('button', { name: '重试上传 b.txt' }));
      await waitFor(() => expect((container.querySelector('.send') as HTMLButtonElement).disabled).toBe(false));
      expect(calls).toBe(2);
    });

    it('adds pasted files and refuses a command with attachments', async () => {
      const sent: string[] = [];
      const onUpload: Upload = async () => ({ id: 'up-3', name: 'shot.txt' });
      const { container, findByText } = render(
        <Composer placeholder="x" working={false} onSend={async (t) => void sent.push(t)} onInterrupt={async () => {}} onUpload={onUpload} />,
      );
      const input = container.querySelector('textarea')!;
      fireEvent.paste(input, { clipboardData: { files: [file('shot.txt')] } });
      await findByText('shot.txt');
      fireEvent.input(input, { target: { value: '/model' } });
      await waitFor(() => expect((container.querySelector('.send') as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(container.querySelector('.send')!);
      await findByText('指令不能带附件，先移除附件');
      expect(sent).toEqual([]);
    });
  });
});
