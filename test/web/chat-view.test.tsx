// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/preact';
import { ChatView } from '../../src/web/components/ChatView.js';
import type { ChatItem } from '../../src/shared/types.js';

afterEach(cleanup);

const items: ChatItem[] = Array.from({ length: 5 }, (_, i) => ({ kind: 'user', id: `m${i}`, ts: null, text: `合成消息 ${i}` }));

describe('ChatView', () => {
  it('reloads the latest page by itself when newer messages arrive at the bottom', () => {
    const onReload = vi.fn();
    const view = render(<ChatView items={items} before={null} onLoadOlder={async () => {}} onReload={onReload} />);
    view.rerender(<ChatView items={items} before={null} newer onLoadOlder={async () => {}} onReload={onReload} />);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('offers a jump to the latest messages while the user reads history', () => {
    const onReload = vi.fn();
    const view = render(<ChatView items={items} before={null} onLoadOlder={async () => {}} onReload={onReload} />);
    const box = view.container.querySelector('.msgs') as HTMLDivElement;
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 400 });
    box.scrollTop = 600;
    fireEvent.scroll(box);
    view.rerender(<ChatView items={items} before={null} newer onLoadOlder={async () => {}} onReload={onReload} />);
    expect(onReload).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: '有新消息 · 回到最新' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('restores scroll position from the anchored item even when tail items are trimmed', async () => {
    let currentItems: ChatItem[] = [
      { kind: 'user', id: 'm2', ts: null, text: '锚点消息' },
      { kind: 'assistant', id: 'm3', ts: null, markdown: '尾部超长回复' },
    ];
    let currentBefore: number | null = 400;
    const heights: Record<string, number> = { m0: 150, m1: 150, m2: 100, m3: 800 };

    let rerenderView!: () => void;
    const onLoadOlder = vi.fn(async () => {
      // Simulate prepending 300px at top while trimming 800px m3 from tail (net scrollHeight shrinks by 500px).
      currentItems = [
        { kind: 'user', id: 'm0', ts: null, text: '更早 0' },
        { kind: 'user', id: 'm1', ts: null, text: '更早 1' },
        { kind: 'user', id: 'm2', ts: null, text: '锚点消息' },
      ];
      currentBefore = 100;
      rerenderView();
    });

    const view = render(<ChatView items={currentItems} before={currentBefore} onLoadOlder={onLoadOlder} />);
    const box = view.container.querySelector('.msgs') as HTMLDivElement;
    let scrollTop = 40;
    Object.defineProperty(box, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => { scrollTop = v; },
    });
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 300 });
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => currentItems.reduce((sum, it) => sum + (heights[it.id] ?? 100), 0),
    });
    rerenderView = () => {
      view.rerender(<ChatView items={currentItems} before={currentBefore} trimmed onLoadOlder={onLoadOlder} />);
    };
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === box) return { top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300, x: 0, y: 0, toJSON: () => ({}) };
      const id = this.dataset?.itemId;
      if (id) {
        let y = 0;
        for (const it of currentItems) {
          const h = heights[it.id] ?? 100;
          if (it.id === id) {
            return { top: y - scrollTop, bottom: y + h - scrollTop, left: 0, right: 300, width: 300, height: h, x: 0, y: y - scrollTop, toJSON: () => ({}) };
          }
          y += h;
        }
      }
      return origRect.call(this);
    };
    try {
      fireEvent.click(view.getByRole('button', { name: '加载更早的内容' }));
      await vi.waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
      // 40px original scrollTop + 300px prepended above m2 = 340px (not clamped to 0 by the -800px tail trim).
      expect(scrollTop).toBe(340);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });
});
