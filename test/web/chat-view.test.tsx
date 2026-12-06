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
});
