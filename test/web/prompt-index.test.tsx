// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/preact';
import { ChatStore } from '../../src/web/chat-store.js';
import { PromptIndexSheet } from '../../src/web/components/PromptIndexSheet.js';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { activity, liveState, pendingInputs, screen } from '../../src/web/state.js';
import type { LiveHandle } from '../../src/web/live.js';
import type { ChatItem, PromptIndexItem } from '../../src/shared/types.js';
import { summary } from './fixtures.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  liveState.value = 'connecting';
  activity.value = null;
  pendingInputs.value = null;
  screen.value = null;
});

const liveStub = () => ({ watch: vi.fn<LiveHandle['watch']>(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() });
const u = (id: string, text = id): ChatItem => ({ kind: 'user', id, ts: null, text });

describe('ChatStore.setAnchored', () => {
  it('keeps target prompt from start, marks tailDropped without auto-setting newer, and flags newer on later live upsert', () => {
    const s = new ChatStore();
    s.setAnchored({
      mode: 'chat',
      transcriptId: 't1',
      items: [u('p3', '第三轮'), { kind: 'assistant', id: 'a3', ts: null, markdown: '回答 3' }],
      before: 200,
      end: 9000,
      hasNewer: true,
    });
    expect(s.items.value.map((i) => i.id)).toEqual(['p3', 'a3']);
    expect(s.before.value).toBe(200);
    expect(s.end.value).toBe(9000);
    expect(s.tailDropped.value).toBe(true);
    expect(s.newer.value).toBe(false);
    expect(s.hasItem('p3')).toBe(true);

    // 实时新消息到来时不覆盖历史窗口，只把 newer 置为 true
    s.upsert([u('p99', '最新提问')], 9500);
    expect(s.items.value.map((i) => i.id)).toEqual(['p3', 'a3']);
    expect(s.newer.value).toBe(true);
    expect(s.end.value).toBe(9500);
  });
});

describe('PromptIndexSheet', () => {
  it('renders prompts, highlights active row, supports local filtering when >= 10 items, and closes on Escape', async () => {
    const items: PromptIndexItem[] = Array.from({ length: 12 }, (_, i) => ({
      id: `p-${i + 1}`,
      offset: i * 100,
      ts: Date.UTC(2026, 11, 27, 9, i),
      preview: i === 2 ? '' : `合成提问 ${i + 1}${i === 5 ? ' nginx 配置' : ''}`,
      ...(i === 2 ? { images: 2 } : {}),
    }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      mode: 'prompts',
      transcriptId: 'tr-1',
      items,
      truncated: true,
    }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const onSelect = vi.fn();
    const onClose = vi.fn();
    const view = render(<PromptIndexSheet paneId="w1:p1" activePromptId="p-6" onClose={onClose} onSelect={onSelect} />);

    expect(await view.findByText('12 条提问')).toBeTruthy();
    expect(view.getByText('对话较长，仅显示最近 12 条提问')).toBeTruthy();
    expect(view.getByText('图片 ×2')).toBeTruthy();
    expect(view.getByText('当前')).toBeTruthy();

    // 前端筛选不触发二次网络请求
    const input = view.getByRole('searchbox', { name: '筛选提问…' });
    fireEvent.input(input, { target: { value: 'nginx' } });
    expect(view.getAllByRole('button', { name: /#6/ })).toHaveLength(1);
    expect(view.queryByText('合成提问 1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(view.getByRole('button', { name: /#6/ }));
    expect(onSelect).toHaveBeenCalledWith(items[5], 'tr-1');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AgentDetail prompt index integration', () => {
  it('jumps locally without refetching when target is already in window, and loads anchored history when outside window', async () => {
    const initialItems: ChatItem[] = [
      { kind: 'user', id: 'p-19', ts: null, text: '第十九轮提问' },
      { kind: 'assistant', id: 'a-19', ts: null, markdown: '第十九轮回答' },
      { kind: 'user', id: 'p-20', ts: null, text: '第二十轮提问' },
      { kind: 'assistant', id: 'a-20', ts: null, markdown: '第二十轮回答' },
    ];
    const anchoredItems: ChatItem[] = [
      { kind: 'user', id: 'p-2', ts: null, text: '第二轮历史提问' },
      { kind: 'assistant', id: 'a-2', ts: null, markdown: '第二轮历史回答' },
    ];
    const indexItems: PromptIndexItem[] = [
      { id: 'p-2', offset: 120, ts: null, preview: '第二轮历史提问' },
      { id: 'p-19', offset: 4800, ts: null, preview: '第十九轮提问' },
      { id: 'p-20', offset: 5200, ts: null, preview: '第二十轮提问' },
    ];

    const f = vi.fn(async (url: string) => {
      const s = String(url);
      if (s.includes('/prompts')) {
        return new Response(JSON.stringify({ mode: 'prompts', transcriptId: 'tr-a', items: indexItems }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (s.includes('/chat?from=120')) {
        return new Response(JSON.stringify({
          mode: 'chat', agentId: 'ag-1', transcriptId: 'tr-a',
          items: anchoredItems, before: 120, end: 6000, hasNewer: true,
        }), { headers: { 'content-type': 'application/json' } });
      }
      if (s.includes('/chat')) {
        return new Response(JSON.stringify({
          mode: 'chat', agentId: 'ag-1', transcriptId: 'tr-a',
          items: initialItems, before: 4000, end: 6000,
        }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ paneId: 'w1:p1', text: 'terminal', revision: 1, dialog: null }), {
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', f);

    const page = render(<AgentDetail paneId="w1:p1" live={liveStub()} agent={summary({ paneId: 'w1:p1' })} />);
    await page.findByText('第二十轮回答');

    // 打开索引，选择已在窗口内的 #2 (p-19) -> 不发 /chat?from= 请求，且目标气泡短暂高亮
    fireEvent.click(page.getByRole('button', { name: '对话索引' }));
    fireEvent.click(await page.findByRole('button', { name: /第十九轮提问/ }));
    await waitFor(() => expect(page.queryByRole('dialog', { name: '对话索引' })).toBeNull());
    expect(f.mock.calls.some(([u]) => String(u).includes('/chat?from='))).toBe(false);
    expect(page.container.querySelector('[data-item-id="p-19"]')?.classList.contains('prompt-flash')).toBe(true);

    // 切到终端视图，再从索引选更早的 p-2 -> 自动切回对话、请求 /chat?from=120 并出现「回到最新对话」
    fireEvent.click(page.getByRole('button', { name: '终端' }));
    fireEvent.click(page.getByRole('button', { name: '对话索引' }));
    fireEvent.click(await page.findByRole('button', { name: /第二轮历史提问/ }));

    expect(await page.findByText('第二轮历史回答')).toBeTruthy();
    expect(f.mock.calls.some(([u]) => String(u).includes('/chat?from=120&transcriptId=tr-a'))).toBe(true);
    expect(page.getByRole('button', { name: '对话' }).getAttribute('aria-pressed')).toBe('true');

    // 停在历史片段时底部给出「回到最新对话」，且未误触顶部自动 loadOlder
    const backBtn = page.getByRole('button', { name: '回到最新对话' });
    expect(backBtn).toBeTruthy();
    expect(f.mock.calls.some(([u]) => String(u).includes('/chat?before='))).toBe(false);

    // 点「回到最新对话」恢复最新一页
    fireEvent.click(backBtn);
    expect(await page.findByText('第二十轮回答')).toBeTruthy();
  });

  it('hides the index button when no conversation exists yet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      mode: 'terminal', reason: 'noConversation', agentId: 'ag-1',
    }), { headers: { 'content-type': 'application/json' } })));
    const page = render(<AgentDetail paneId="w1:p1" live={liveStub()} agent={summary({ paneId: 'w1:p1', chatMode: 'terminal' })} />);
    await page.findByText('还没有对话，发出第一条消息后显示');
    expect(page.queryByRole('button', { name: '对话索引' })).toBeNull();
  });
});
