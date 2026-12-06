// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/preact';
import { Composer } from '../../src/web/components/Composer.js';
import { ApiError } from '../../src/web/api.js';

afterEach(cleanup);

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
});
