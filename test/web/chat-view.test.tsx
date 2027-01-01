// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { ChatView, waitingTool } from '../../src/web/components/ChatView.js';
import { api, ApiError } from '../../src/web/api.js';
import { language } from '../../src/web/locale.js';
import type { ChatItem } from '../../src/shared/types.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const items: ChatItem[] = Array.from({ length: 5 }, (_, i) => ({ kind: 'user', id: `m${i}`, ts: null, text: `合成消息 ${i}` }));

describe('ChatView when the page is shorter than the screen', () => {
  let sizes = { clientHeight: 0, scrollHeight: 0 };
  const stub = (name: 'clientHeight' | 'scrollHeight') => Object.defineProperty(HTMLElement.prototype, name, {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('msgs') ? sizes[name] : 0; },
  });
  afterEach(() => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
  });
  const one: ChatItem[] = [{ kind: 'assistant', id: 'a1', ts: null, markdown: '只有一句' }];

  it('loads earlier messages by itself while they do not fill the screen, at most three times', async () => {
    sizes = { clientHeight: 600, scrollHeight: 200 };
    stub('clientHeight');
    stub('scrollHeight');
    const onLoadOlder = vi.fn();
    function Host() {
      const [before, setBefore] = useState(1000);
      return <ChatView paneId="fixture" items={one} before={before} onLoadOlder={async () => {
        onLoadOlder();
        setBefore((b) => b - 100);
      }} />;
    }
    render(<Host />);
    await vi.waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 30));
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
  });

  it('does not load by itself once the page fills the screen', async () => {
    sizes = { clientHeight: 600, scrollHeight: 900 };
    stub('clientHeight');
    stub('scrollHeight');
    const onLoadOlder = vi.fn(async () => {});
    render(<ChatView paneId="fixture" items={one} before={1000} onLoadOlder={onLoadOlder} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(onLoadOlder).not.toHaveBeenCalled();
  });
});

describe('ChatView', () => {
  it('renders formulas in replies and user bubbles while keeping user text literal', async () => {
    const view = render(<ChatView paneId="fixture" before={null} onLoadOlder={async () => {}} items={[
      { kind: 'user', id: 'prompt', ts: null, text: '**比较** <x>\n$x^2$ 和 `$y$`' },
      { kind: 'assistant', id: 'reply', ts: null, markdown: String.raw`\[\frac{x}{2}\]` },
    ]} />);
    const user = view.container.querySelector('.me')!;
    expect(user.textContent).toContain('**比较** <x>\n');
    expect(user.textContent).toContain(' 和 `$y$`');
    await vi.waitFor(() => expect(user.querySelectorAll('math')).toHaveLength(1));
    expect(user.querySelector('msup')).toBeTruthy();
    expect(view.container.querySelector('.ai math[display="block"] mfrac')).toBeTruthy();
  });

  it('shows attachments under a sent message and marks expired attachment images', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 410 })));
    const sent: ChatItem[] = [{
      kind: 'user', id: 'u1', ts: null, text: '',
      images: [{ id: 'a.img', label: 'shot.jpg', attachment: true }], files: [{ name: 'build.log' }],
    }];
    const view = render(<ChatView paneId="fixture" items={sent} before={null} onLoadOlder={async () => {}} onReload={() => {}} />);
    const bubble = view.container.querySelector('[data-item-id="u1"]')!;
    expect(bubble.querySelector('.me')).toBeNull();
    expect(bubble.querySelector('.attach-file')!.textContent).toContain('build.log');
    fireEvent.error(bubble.querySelector('img')!);
    expect(await view.findByText('附件已过期')).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'HEAD' }));
  });

  it.each([200, 503])('allows opening the original after a failed preview with HEAD %s', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
    const view = render(<ChatView paneId="fixture" items={[{ kind: 'user', id: 'u', ts: null, text: '',
      images: [{ id: 'large', label: 'large.jpg', attachment: true }] }]} before={null} onLoadOlder={async () => {}} />);
    fireEvent.error(view.getByRole('img'));
    fireEvent.click(await view.findByText('打开原图'));
    expect(view.container.querySelector('.image-original')?.getAttribute('src')).toMatch(/images\/large$/);
    expect(view.queryByText('附件已过期')).toBeNull();
  });

  it('reloads the latest page by itself when newer messages arrive at the bottom', () => {
    const onReload = vi.fn();
    const view = render(<ChatView paneId="fixture" items={items} before={null} onLoadOlder={async () => {}} onReload={onReload} />);
    view.rerender(<ChatView paneId="fixture" items={items} before={null} newer onLoadOlder={async () => {}} onReload={onReload} />);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('offers a jump to the latest messages while the user reads history', () => {
    const onReload = vi.fn();
    const view = render(<ChatView paneId="fixture" items={items} before={null} onLoadOlder={async () => {}} onReload={onReload} />);
    const box = view.container.querySelector('.msgs') as HTMLDivElement;
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 400 });
    box.scrollTop = 600;
    fireEvent.scroll(box);
    view.rerender(<ChatView paneId="fixture" items={items} before={null} newer onLoadOlder={async () => {}} onReload={onReload} />);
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

    const view = render(<ChatView paneId="fixture" items={currentItems} before={currentBefore} onLoadOlder={onLoadOlder} />);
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
      view.rerender(<ChatView paneId="fixture" items={currentItems} before={currentBefore} trimmed onLoadOlder={onLoadOlder} />);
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

  it('shows bounded same-origin previews and loads the original inside the page on demand', () => {
    const attachment = { id: '0.0.fixture', label: '合成预览' };
    const view = render(<ChatView paneId="w1:p1" before={null} onLoadOlder={async () => {}} items={[
      { id: 'reply', ts: null, kind: 'assistant', markdown: '![预览](https://example.com/filtered.png)', images: [attachment] },
      { id: 'tool', ts: null, kind: 'tool', name: 'screenshot', summary: '截图', status: 'ok',
        input: '', output: null, images: [{ id: '1.0.fixture', label: '工具截图' }] },
    ]} />);
    const image = view.getByRole('img', { name: '合成预览' });
    expect(image.getAttribute('src')).toBe('/herdr/api/agents/w1%3Ap1/images/0.0.fixture?preview=1');
    expect(image.getAttribute('loading')).toBe('lazy');
    expect(view.getByRole('img', { name: '工具截图' })).toBeTruthy();
    expect(view.queryByRole('img', { name: '预览' })).toBeNull();
    fireEvent.error(image);
    fireEvent.click(view.getByRole('button', { name: '打开原图：合成预览' }));
    expect(view.getByRole('img', { name: '合成预览' }).getAttribute('src')).toBe('/herdr/api/agents/w1%3Ap1/images/0.0.fixture');
  });

  it('retries a failed image preview when connectivity returns, up to twice', () => {
    const view = render(<ChatView paneId="w1:p1" before={null} onLoadOlder={async () => {}} items={[
      { id: 'reply', ts: null, kind: 'assistant', markdown: '', images: [{ id: '0.0.retry', label: '重试预览' }] },
    ]} />);
    const first = view.getByRole('img', { name: '重试预览' });
    expect(first.getAttribute('src')).toBe('/herdr/api/agents/w1%3Ap1/images/0.0.retry?preview=1');
    fireEvent.error(first);
    expect(view.getByText('打开原图')).toBeTruthy();

    fireEvent(window, new Event('online'));
    const second = view.getByRole('img', { name: '重试预览' });
    expect(second.getAttribute('src')).toBe('/herdr/api/agents/w1%3Ap1/images/0.0.retry?preview=1&r=1');
    fireEvent.error(second);

    fireEvent(document, new Event('visibilitychange'));
    const third = view.getByRole('img', { name: '重试预览' });
    expect(third.getAttribute('src')).toBe('/herdr/api/agents/w1%3Ap1/images/0.0.retry?preview=1&r=2');
    fireEvent.error(third);

    // 达到重试上限后保持「打开原图」，不再反复重拉
    fireEvent(window, new Event('online'));
    expect(view.queryByRole('img', { name: '重试预览' })).toBeNull();
    expect(view.getByText('打开原图')).toBeTruthy();
  });
});

describe('ChatView compact summary', () => {
  it('shows a compact summary as one line that opens on tap', () => {
    const view = render(<ChatView paneId="fixture" before={null} onLoadOlder={async () => {}} items={[
      { kind: 'user', id: 'u1', ts: null, text: '合成提问' },
      { kind: 'compact', id: 'c1', ts: null, text: '## 合成摘要\n\n之前做了这些事' },
    ]} />);
    const line = view.getByRole('button', { name: '上下文已压缩' });
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(view.queryByText('之前做了这些事')).toBeNull();
    fireEvent.click(line);
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(view.getByText('之前做了这些事')).toBeTruthy();
    fireEvent.click(line);
    expect(view.queryByText('之前做了这些事')).toBeNull();
  });
});

describe('ChatView long user message', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `合成第 ${i + 1} 行`).join('\n');
  const show = (text: string) => render(<ChatView paneId="fixture" before={null} onLoadOlder={async () => {}} items={[{ kind: 'user', id: 'u1', ts: null, text }]} />);

  it('folds a message over 12 lines and opens it on tap', () => {
    const view = show(lines(20));
    const bubble = view.container.querySelector('.me')!;
    const more = view.getByRole('button', { name: '展开全文' });
    expect(bubble.classList.contains('folded')).toBe(true);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(bubble.classList.contains('folded')).toBe(false);
    const less = view.getByRole('button', { name: '收起' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(less);
    expect(bubble.classList.contains('folded')).toBe(true);
  });

  it('folds one very long line too', () => {
    const view = show('长'.repeat(700));
    expect(view.getByRole('button', { name: '展开全文' })).toBeTruthy();
    expect(view.container.querySelector('.me.folded')).not.toBeNull();
  });

  it('leaves a message of 12 lines alone', () => {
    const view = show(lines(12));
    expect(view.queryByRole('button', { name: '展开全文' })).toBeNull();
    expect(view.container.querySelector('.me.folded')).toBeNull();
  });
});

describe('ChatView progress notes', () => {
  const show = (text: string) => render(<ChatView paneId="fixture" before={null} onLoadOlder={async () => {}} items={[
    { kind: 'user', id: 'u1', ts: null, text: '合成提问' }, { kind: 'note', id: 'n1', ts: null, text },
    { kind: 'assistant', id: 'a1', ts: null, markdown: '合成回复' },
  ]} />);

  it('shows a note between tool rows, apart from replies', () => {
    const view = show('测试通过，接着看 `main` <img src=x onerror=alert(1)>');
    const note = view.container.querySelector('.progress-note')!;
    expect(note.textContent).toContain('测试通过，接着看 main');
    expect(note.querySelector('code')!.textContent).toBe('main');
    expect(note.querySelector('[onerror]')).toBeNull();
    expect(note.querySelector('button')).toBeNull();
    expect(view.container.querySelectorAll('.msgs > .ai')).toHaveLength(1);
  });

  it('folds an unusually long note', () => {
    const view = show('长'.repeat(500));
    expect(view.container.querySelector('.progress-note .ai.folded')).not.toBeNull();
    fireEvent.click(view.getByRole('button', { name: '展开全文' }));
    expect(view.container.querySelector('.progress-note .ai.folded')).toBeNull();
    expect(view.getByRole('button', { name: '收起' })).toBeTruthy();
  });
});

describe('ChatView message sent only in part', () => {
  afterEach(() => vi.restoreAllMocks());
  const head = Array.from({ length: 20 }, (_, i) => `合成第 ${i + 1} 行`).join('\n');
  const full = head + '\n合成的最后一行';
  const show = (item: ChatItem, onReload?: () => void) =>
    render(<ChatView paneId="w1:p1" before={null} onLoadOlder={async () => {}} onReload={onReload} items={[item]} />);

  it('reads the rest of a long message when it is opened, once', async () => {
    const get = vi.spyOn(api, 'message').mockResolvedValue({ text: full });
    const view = show({ kind: 'user', id: 'u1', ts: null, text: head, textToken: 'tok' });
    expect(get).not.toHaveBeenCalled();
    expect(view.container.querySelector('.me.folded')).not.toBeNull();
    fireEvent.click(view.getByRole('button', { name: '展开全文' }));
    await view.findByText(/合成的最后一行/);
    expect(get).toHaveBeenCalledWith('w1:p1', 'tok', expect.any(AbortSignal));
    expect(view.container.querySelector('.me.folded')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: '收起' }));
    fireEvent.click(view.getByRole('button', { name: '展开全文' }));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('offers the fold button even when the start alone is short', () => {
    vi.spyOn(api, 'message').mockResolvedValue({ text: full });
    const view = show({ kind: 'user', id: 'u1', ts: null, text: '只有一行开头', textToken: 'tok' });
    expect(view.getByRole('button', { name: '展开全文' })).toBeTruthy();
  });

  it('offers a retry when the rest cannot be read', async () => {
    const get = vi.spyOn(api, 'message').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ text: full });
    const view = show({ kind: 'user', id: 'u1', ts: null, text: head, textToken: 'tok' });
    fireEvent.click(view.getByRole('button', { name: '展开全文' }));
    fireEvent.click(await view.findByRole('button', { name: '加载失败，点此重试' }));
    await view.findByText(/合成的最后一行/);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reloads the chat when the transcript changed under the message', async () => {
    const get = vi.spyOn(api, 'message').mockRejectedValue(new ApiError(409, 'transcript_changed'));
    const reload = vi.fn();
    const view = show({ kind: 'user', id: 'u1', ts: null, text: head, textToken: 'tok' }, reload);
    fireEvent.click(view.getByRole('button', { name: '展开全文' }));
    fireEvent.click(await view.findByRole('button', { name: '对话记录已变化，点击重新加载' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('reads a compact summary when it is opened and never shows half of it', async () => {
    let finish: (value: { text: string }) => void = () => {};
    vi.spyOn(api, 'message').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const view = show({ kind: 'compact', id: 'c1', ts: null, text: '## 合成摘要的开头', textToken: 'tok' });
    fireEvent.click(view.getByRole('button', { name: '上下文已压缩' }));
    expect(view.queryByText('合成摘要的开头')).toBeNull();
    expect(view.getByRole('status').textContent).toBe('加载中…');
    finish({ text: '## 合成摘要的开头\n\n完整的摘要正文' });
    await view.findByText('完整的摘要正文');
  });
});

describe('ChatView turn end time', () => {
  const at = (day: number, hour: number, minute: number) => new Date(2030, 4, day, hour, minute).getTime();
  const turn = (start: number, end: number): ChatItem[] => [
    { kind: 'user', id: 'u1', ts: start, text: '合成提问' },
    { kind: 'assistant', id: 'a1', ts: end, markdown: '合成回复' },
  ];
  const labels = (c: Element) => [...c.querySelectorAll('.turn-end')].map((n) => n.textContent);
  const show = (items: ChatItem[], props: Partial<Parameters<typeof ChatView>[0]> = {}) =>
    render(<ChatView paneId="fixture" items={items} before={null} settled onLoadOlder={async () => {}} {...props} />).container;

  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: at(20, 18, 0) }); });
  afterEach(() => { vi.useRealTimers(); language.value = 'zh'; });

  it('shows the end time under the last reply', () => {
    const c = show(turn(at(20, 14, 26), at(20, 14, 32)));
    expect(labels(c)).toEqual(['14:32 结束']);
    expect(c.querySelector('[data-item-id="a1"]')!.nextElementSibling!.className).toContain('turn-end');
  });

  it('adds the day only when the turn ended on a later day or its question is not loaded', () => {
    expect(labels(show(turn(at(18, 9, 0), at(18, 9, 5))))).toEqual(['09:05 结束']);
    cleanup();
    expect(labels(show(turn(at(18, 23, 50), at(19, 0, 12))))).toEqual(['5月19日 00:12 结束']);
    cleanup();
    expect(labels(show(turn(at(19, 23, 50), at(20, 0, 12))))).toEqual(['今天 00:12 结束']);
    cleanup();
    expect(labels(show(turn(at(18, 9, 0), at(18, 9, 5)).slice(1)))).toEqual(['5月18日 09:05 结束']);
  });

  it('waits until the agent has finished', () => {
    const items = turn(at(20, 14, 26), at(20, 14, 32));
    expect(labels(show(items, { settled: false }))).toEqual([]);
    cleanup();
    expect(labels(show([...items, { kind: 'user', id: 'u2', ts: at(20, 15, 0), text: '下一个合成提问' }], { settled: false }))).toEqual(['14:32 结束']);
  });

  it('does not date the last turn while its newest messages are not loaded', () => {
    const items = turn(at(20, 14, 26), at(20, 14, 32));
    expect(labels(show(items, { tailDropped: true }))).toEqual([]);
    cleanup();
    expect(labels(show(items, { newer: true }))).toEqual([]);
  });

  it('says the time is approximate when only the start of the last step is recorded', () => {
    const items = turn(at(20, 14, 26), at(20, 14, 32));
    expect(labels(show(items, { startTimesOnly: true }))).toEqual(['约 14:32 结束']);
    cleanup();
    expect(labels(show([...items, { kind: 'tool', id: 't1', ts: at(20, 14, 40), name: 'Bash', summary: 'npm test', status: 'ok', input: '', output: null }])))
      .toEqual(['约 14:40 结束']);
    cleanup();
    language.value = 'en';
    expect(labels(show(items, { startTimesOnly: true }))).toEqual(['Ended around 14:32']);
    cleanup();
    expect(labels(show(items))).toEqual(['Ended 14:32']);
  });

  it('stays at the bottom when the end time appears', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return 700; } });
    try {
      const items = turn(at(20, 14, 26), at(20, 14, 32));
      const view = render(<ChatView paneId="fixture" items={items} before={null} settled={false} onLoadOlder={async () => {}} />);
      const box = view.container.querySelector('.msgs') as HTMLElement;
      box.scrollTop = 0;
      view.rerender(<ChatView paneId="fixture" items={items} before={null} settled onLoadOlder={async () => {}} />);
      expect(box.scrollTop).toBe(700);
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });
});

describe('the step waiting for approval', () => {
  const ask: ChatItem = { kind: 'user', id: 'u1', ts: null, text: '清理一下' };
  const step = (id: string, status: 'pending' | 'ok'): ChatItem => ({
    kind: 'tool', id, ts: null, name: 'Bash', summary: `合成命令 ${id}`, status, input: '', output: null,
  });
  const noop = async () => {};

  it('is marked as waiting instead of running', () => {
    const list = [ask, step('t1', 'ok'), step('t2', 'pending')];
    const page = render(<ChatView paneId="w1:p1" items={list} before={null} onLoadOlder={noop} needsInput />);
    const row = page.container.querySelector('[data-item-id="t2"]')!;
    expect(row.textContent).toContain('等你确认');
    expect(row.querySelector('.spin')).toBeNull();
    expect(page.container.querySelector('[data-item-id="t1"]')!.textContent).not.toContain('等你确认');

    page.rerender(<ChatView paneId="w1:p1" items={list} before={null} onLoadOlder={noop} />);
    expect(row.textContent).not.toContain('等你确认');
    expect(row.querySelector('.spin')).toBeTruthy();
  });

  it('is left alone when it cannot be told apart', () => {
    expect(waitingTool([ask, step('t1', 'pending')])).toBe('t1');
    expect(waitingTool([ask, step('t1', 'pending'), step('t2', 'pending')])).toBeNull();
    expect(waitingTool([step('t1', 'pending'), ask])).toBeNull();
  });
});
