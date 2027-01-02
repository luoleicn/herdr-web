// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { Composer } from '../../src/web/components/Composer.js';
import { handleServerMsg, suggestion } from '../../src/web/state.js';
import { setSkinPreference } from '../../src/web/theme.js';

afterEach(() => {
  // 监听的清理在下一帧才做，等它做完再拆测试环境
  act(() => cleanup());
  vi.useRealTimers();
  suggestion.value = null;
  setSkinPreference('classic');
  localStorage.clear();
});

function open(first: { suggestion?: string; working?: boolean } = { suggestion: '运行一下测试' }) {
  const sent: string[] = [];
  const ui = (p: typeof first) => (
    <Composer placeholder="发消息" working={!!p.working} suggestion={p.suggestion} onSend={async (text) => void sent.push(text)} onInterrupt={async () => {}} />
  );
  const view = render(ui(first));
  const input = view.container.querySelector('textarea')!;
  const send = () => view.container.querySelector<HTMLButtonElement>('.send')!;
  return { ...view, sent, input, send, set: (p: typeof first) => view.rerender(ui(p)) };
}

describe('下一句建议', () => {
  it('iOS 将建议与草稿分开，点建议只填入，连点不会发送', () => {
    vi.useFakeTimers();
    setSkinPreference('ios');
    const v = open();
    expect(v.input.placeholder).toBe('发消息');
    expect(v.send().disabled).toBe(true);
    fireEvent.click(v.container.querySelector('.suggestion-chip')!);
    expect(v.input.value).toBe('运行一下测试');
    expect(v.container.querySelector('.suggestion-chip')).toBeNull();
    fireEvent.click(v.send());
    expect(v.sent).toEqual([]);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(v.send());
    expect(v.sent).toEqual(['运行一下测试']);
  });

  it('点一下填进来，连点不会发出，再点一次才发', async () => {
    vi.useFakeTimers();
    const v = open();
    expect(v.input.placeholder).toBe('运行一下测试');
    expect(v.container.querySelector('.offer')?.textContent).toBe('运行一下测试');
    expect(v.send().getAttribute('aria-label')).toBe('填入建议：运行一下测试');
    fireEvent.click(v.send());
    expect(v.input.value).toBe('运行一下测试');
    expect(v.container.querySelector('.offer')).toBeNull();
    expect(v.send().getAttribute('aria-label')).toBe('发送');
    fireEvent.click(v.send());
    expect(v.sent).toEqual([]);
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.click(v.send());
    vi.useRealTimers();
    await waitFor(() => expect(v.input.value).toBe(''));
    expect(v.sent).toEqual(['运行一下测试']);
    // 旧建议还没撤下时不再显示；换了新的才显示
    expect(v.input.placeholder).toBe('发消息');
    expect(v.send().disabled).toBe(true);
    v.set({ suggestion: '提交推送' });
    expect(v.input.placeholder).toBe('提交推送');
  });

  it('自己打字时照常发送，清空后建议又出现', () => {
    const v = open();
    fireEvent.input(v.input, { target: { value: '先等等' } });
    expect(v.send().getAttribute('aria-label')).toBe('发送');
    fireEvent.click(v.send());
    expect(v.sent).toEqual(['先等等']);
    cleanup();
    const again = open();
    fireEvent.input(again.input, { target: { value: '先' } });
    fireEvent.input(again.input, { target: { value: '' } });
    expect(again.send().getAttribute('aria-label')).toBe('填入建议：运行一下测试');
  });

  it('运行中或没有建议时和原来一样', () => {
    const v = open({ suggestion: '运行一下测试', working: true });
    expect(v.input.placeholder).toBe('发消息');
    expect(v.send().disabled).toBe(true);
    v.set({});
    expect(v.input.placeholder).toBe('发消息');
    expect(v.send().disabled).toBe(true);
  });

  it('有建议时长按仍然弹出常用语，松手不会填入', () => {
    vi.useFakeTimers();
    const v = open();
    fireEvent.pointerDown(v.container.querySelector('.send-hold')!, { button: 0, isPrimary: true, clientX: 10, clientY: 10 });
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.pointerUp(v.send());
    fireEvent.click(v.send());
    expect(v.container.querySelector('.phrase-menu')).not.toBeNull();
    expect(v.input.value).toBe('');
  });

  it('记下网关推来的建议', () => {
    handleServerMsg({ type: 'suggestion', paneId: 'w1:p1', text: '运行一下测试' });
    expect(suggestion.value).toMatchObject({ paneId: 'w1:p1', text: '运行一下测试' });
  });
});
