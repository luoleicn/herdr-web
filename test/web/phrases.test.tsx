// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { Composer } from '../../src/web/components/Composer.js';
import { setLanguage } from '../../src/web/locale.js';
import { MAX_PHRASES, phrases, setPhrases } from '../../src/web/phrases.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  // 监听的清理在下一帧才做，等它做完再拆测试环境
  act(() => cleanup());
  vi.useRealTimers();
  setPhrases(null);
  setLanguage('zh');
  localStorage.clear();
});

function open(initialText?: string) {
  const sent: string[] = [];
  const view = render(
    <Composer placeholder="x" working={false} initialText={initialText} onSend={async (text) => void sent.push(text)} onInterrupt={async () => {}} />,
  );
  const send = view.container.querySelector<HTMLButtonElement>('.send')!;
  const spot = view.container.querySelector('.send-hold')!;
  const input = view.container.querySelector('textarea')!;
  const down = (x = 10) => fireEvent.pointerDown(spot, { button: 0, isPrimary: true, clientX: x, clientY: 10 });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const menu = () => [...view.container.querySelectorAll('.phrase-menu button')].map((b) => b.textContent);
  const hold = () => { down(); wait(500); fireEvent.pointerUp(spot); fireEvent.click(send.disabled ? spot : send); };
  return { ...view, sent, send, spot, input, down, wait, menu, hold };
}

describe('长按发送键', () => {
  it('输入框为空时也能弹出，点一句只填进去，再点发送才发', async () => {
    const v = open();
    expect(v.send.disabled).toBe(true);
    v.hold();
    expect(v.menu()).toEqual(['提交推送', '部署上线', '继续', '按你的建议改', '编辑常用语']);
    fireEvent.click(v.getByText('部署上线'));
    expect(v.input.value).toBe('部署上线');
    expect(v.menu()).toEqual([]);
    expect(v.sent).toEqual([]);
    fireEvent.click(v.send);
    vi.useRealTimers();
    await waitFor(() => expect(v.sent).toEqual(['部署上线']));
  });

  it('已有文字时，松手不会发出去，选的一句接在后面', () => {
    const v = open('先别动配置');
    v.hold();
    expect(v.sent).toEqual([]);
    expect(v.menu()).toHaveLength(5);
    fireEvent.click(v.getByText('继续'));
    expect(v.input.value).toBe('先别动配置\n\n继续');
    expect(v.sent).toEqual([]);
  });

  it('短按照常发送；手指滑开或提前松手不弹出', () => {
    const v = open('好');
    v.down();
    v.wait(300);
    fireEvent.pointerUp(v.spot);
    fireEvent.click(v.send);
    v.wait(1000);
    expect(v.sent).toEqual(['好']);
    expect(v.menu()).toEqual([]);

    v.down();
    fireEvent.pointerMove(v.spot, { clientX: 40, clientY: 10 });
    v.wait(1000);
    expect(v.menu()).toEqual([]);
  });

  it('手机上松手的点击会落在刚弹出的遮罩上，菜单仍然开着', () => {
    const v = open('好');
    v.down();
    v.wait(500);
    fireEvent.pointerUp(v.spot);
    fireEvent.click(v.container.querySelector('.phrase-back')!);
    expect(v.menu()).toHaveLength(5);
    expect(v.sent).toEqual([]);
  });

  it('点旁边或按 Esc 关掉，之后点发送仍然有效', () => {
    const v = open('好');
    v.hold();
    const back = v.container.querySelector('.phrase-back')!;
    fireEvent.pointerDown(back);
    fireEvent.click(back);
    expect(v.menu()).toEqual([]);
    fireEvent.contextMenu(v.spot);
    expect(v.menu()).toHaveLength(5);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(v.menu()).toEqual([]);
    fireEvent.click(v.send);
    expect(v.sent).toEqual(['好']);
  });
});

describe('编辑常用语', () => {
  function edit() {
    const v = open();
    v.hold();
    fireEvent.click(v.getByText('编辑常用语'));
    const fields = () => [...v.container.querySelectorAll<HTMLInputElement>('.phrase-row input')];
    return { ...v, fields };
  }

  it('改文字、删除、增加都马上存下来', () => {
    const v = edit();
    expect(v.fields().map((f) => f.value)).toEqual(['提交推送', '部署上线', '继续', '按你的建议改']);
    fireEvent.input(v.fields()[0]!, { target: { value: '提交，先别推送' } });
    fireEvent.click(v.getByRole('button', { name: '删除 继续' }));
    const add = v.container.querySelector<HTMLInputElement>('.phrase-add input')!;
    fireEvent.input(add, { target: { value: ' 跑一遍测试 ' } });
    fireEvent.submit(v.container.querySelector('.phrase-add')!);
    expect(add.value).toBe('');
    const want = ['提交，先别推送', '部署上线', '按你的建议改', '跑一遍测试'];
    expect(phrases()).toEqual(want);
    expect(JSON.parse(localStorage.getItem('herdr-web:phrases')!)).toEqual(want);
    fireEvent.click(v.getByRole('button', { name: '关闭' }));
    v.hold();
    expect(v.menu()).toEqual([...want, '编辑常用语']);
  });

  it('清空的一句离开时去掉，重复的不再加；删光后只剩编辑', () => {
    const v = edit();
    fireEvent.input(v.fields()[1]!, { target: { value: '' } });
    expect(v.fields()).toHaveLength(4);
    fireEvent.blur(v.fields()[1]!);
    expect(v.fields()).toHaveLength(3);
    const add = v.container.querySelector<HTMLInputElement>('.phrase-add input')!;
    fireEvent.input(add, { target: { value: '继续' } });
    fireEvent.submit(v.container.querySelector('.phrase-add')!);
    expect(phrases()).toEqual(['提交推送', '继续', '按你的建议改']);
    for (let i = 0; i < 3; i++) fireEvent.click(v.container.querySelector('.phrase-del')!);
    expect(phrases()).toEqual([]);
    fireEvent.click(v.getByRole('button', { name: '关闭' }));
    v.hold();
    expect(v.menu()).toEqual(['编辑常用语']);
  });

  it('用方向键调整顺序', () => {
    const v = edit();
    fireEvent.keyDown(v.getByRole('button', { name: '移动 提交推送' }), { key: 'ArrowDown' });
    expect(phrases()).toEqual(['部署上线', '提交推送', '继续', '按你的建议改']);
  });

  it('没编辑过时跟着界面语言；存的内容坏了就用默认', async () => {
    setLanguage('en');
    expect(phrases()[0]).toBe('Commit and push');
    for (const [saved, want] of [['{"a":1}', '提交推送'], ['[1,"  ","好"]', '好']] as const) {
      localStorage.setItem('herdr-web:phrases', saved);
      vi.resetModules();
      expect((await import('../../src/web/phrases.js')).phrases()[0]).toBe(want);
    }
    setLanguage('zh');
    setPhrases(Array.from({ length: MAX_PHRASES }, (_, i) => `第 ${i} 句`));
    const v = edit();
    expect(v.container.querySelector<HTMLInputElement>('.phrase-add input')!.disabled).toBe(true);
  });
});
