// 对话页的加载状态和视图切换：什么时候显示对话、什么时候切到终端，全部在这里决定。
// 只是纯函数；请求、实时订阅和画面读取这些副作用留在 useAgentChat 和 useAgentTerminal 里。

export type PageView = 'chat' | 'terminal';

export interface PageState {
  load: 'loading' | 'ready' | 'failed';
  /** 显示不了对话的原因；能显示对话或还在加载时是空串。 */
  reason: string;
  /** 写操作要带的 agent 标识；没确认时为 null。 */
  agentId: string | null;
  /** 侧边对话的匿名记录标识，用于隔离手机草稿。 */
  sideId?: string;
  view: PageView;
  /** 用户上一次主动选的是对话页（默认是）：对话确认下来后据此切回对话页。 */
  preferChat: boolean;
  /** 指令面板开着时需要切到终端：等面板收起再切，免得面板被挤掉。 */
  terminalPending: boolean;
}

type Page = { mode: 'chat'; codexThread?: 'side'; transcriptId?: string } | { mode: 'terminal'; reason: string };

export type PageEvent =
  /** 重新加载对话（例如对话记录换了）。 */
  | { type: 'reload' }
  /** 加载完成。panelOpen：此刻指令面板是否开着。 */
  | { type: 'loaded'; page: Page; agentId: string | null; panelOpen: boolean; blocked?: boolean }
  | { type: 'failed' }
  /** 页面停在终端时，列表状态变了，再问一次服务器。 */
  | { type: 'probed'; page: Page; agentId: string | null; panelOpen: boolean }
  /** 列表说这个窗格已经能看对话，页面却还停在终端：接下来会重新加载。 */
  | { type: 'chatConfirmed' }
  /** 用户点了「对话」或「终端」。 */
  | { type: 'chose'; view: PageView }
  | { type: 'panelClosed' };

export const initialPageState: PageState = {
  load: 'loading', reason: '', agentId: null, view: 'chat', preferChat: true, terminalPending: false,
};

/** 重新确认到对话时是否切回对话页：用户没选终端，且指令面板没开着。 */
export function returnsToChat(s: PageState, panelOpen: boolean): boolean {
  return s.preferChat && !panelOpen;
}

export function pageReducer(s: PageState, e: PageEvent): PageState {
  switch (e.type) {
    case 'reload':
      return { ...s, load: 'loading', reason: '', agentId: null };
    case 'failed':
      return { ...s, load: 'failed' };
    case 'loaded': {
      const ready = { ...s, load: 'ready' as const, agentId: e.agentId,
        sideId: e.page.mode === 'chat' && e.page.codexThread === 'side' ? e.page.transcriptId : undefined };
      if (e.page.mode === 'chat') return { ...ready, reason: '' };
      if (e.page.reason === 'codexReview' || (e.blocked && s.preferChat)) {
        return { ...ready, view: 'chat', reason: e.page.reason, terminalPending: false };
      }
      // 新 agent 还没有对话：留在对话页，可以直接发第一条消息，记录写出后自动加载
      if (e.page.reason === 'noConversation') return { ...ready, reason: e.page.reason };
      return e.panelOpen
        ? { ...ready, reason: e.page.reason, terminalPending: true }
        : { ...ready, reason: e.page.reason, view: 'terminal' };
    }
    case 'probed':
      if (e.page.mode === 'terminal') return { ...s, reason: e.page.reason, agentId: e.agentId, sideId: undefined };
      return { ...s, reason: '', agentId: e.agentId, sideId: e.page.codexThread === 'side' ? e.page.transcriptId : undefined,
        view: returnsToChat(s, e.panelOpen) ? 'chat' : s.view };
    case 'chatConfirmed':
      return s.preferChat ? { ...s, view: 'chat' } : s;
    case 'chose':
      return { ...s, view: e.view, preferChat: e.view === 'chat' };
    case 'panelClosed':
      if (!s.terminalPending) return s;
      return { ...s, terminalPending: false, view: s.reason ? 'terminal' : s.view };
  }
}
