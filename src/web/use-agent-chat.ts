import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import type { AgentPage, AgentSummary, ShownPage, WatchState } from '../shared/types';
import { api, ApiError } from './api';
import { ChatStore } from './chat-store';
import type { LiveHandle } from './live';
import { activity, liveState, onChat, pendingInputs, screen, suggestion } from './state';
import { initialPageState, pageReducer } from './agent-page-state';

export interface AgentContext {
  paneId: string;
  agent: AgentSummary | null;
  live: LiveHandle;
  /** 打开页面时已经发出的第一页请求，只用一次。 */
  firstPage?: Promise<AgentPage>;
}

/** 首屏、历史和实时消息共用同一代游标。切换对话后忽略上一次请求的结果。 */
export function useAgentChat(props: AgentContext, viewport: boolean) {
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  // 加载状态和对话/终端视图的切换规则见 agent-page-state.ts
  const [page, dispatch] = useReducer(pageReducer, initialPageState);
  const { view, reason, agentId, load: loadState } = page;
  const latestPage = useRef(page);
  latestPage.current = page;
  const showScreen = view === 'terminal' || viewport;
  const latestView = useRef({ viewport, showScreen });
  latestView.current = { viewport, showScreen };
  const firstPage = useRef(props.firstPage);
  const generation = useRef(0);
  const jumps = useRef(0);
  const [request, setRequest] = useState(0);
  const live = liveState.value;
  const isBlocked = agent?.status === 'blocked';
  const blocked = useRef(isBlocked);
  blocked.current = isBlocked;

  /** 读到的位置和正在显示的页面。网关据此推送后续内容，页面过时时发 chat_reset。 */
  function shown(): WatchState {
    const { load, reason, agentId } = latestPage.current;
    if (load !== 'ready') return {};
    return { ...store.cursor(), page: { reason: (reason || null) as ShownPage['reason'], verified: agentId !== null } };
  }

  function reload() {
    generation.current++;
    store.end.value = null;
    if (screen.peek()?.paneId === paneId) screen.value = null;
    if (pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
    dispatch({ type: 'reload' });
    setRequest((n) => n + 1);
  }

  useEffect(() => onChat((m) => {
    if (m.paneId !== paneId) return;
    if (m.type === 'chat_reset') {
      if (latestPage.current.load === 'ready') reload();
    } else if (store.end.peek() !== null) store.upsert(m.items, m.end);
  }), [paneId, store]);

  useEffect(() => {
    let cancelled = false;
    const started = generation.current;
    const first = firstPage.current ?? api.chat(paneId);
    firstPage.current = undefined;
    first
      .then((r) => {
        if (cancelled || started !== generation.current) return;
        if (r.mode === 'chat') store.setInitial(r);
        dispatch({ type: 'loaded', page: r, agentId: r.agentId, panelOpen: latestView.current.viewport, blocked: blocked.current });
      })
      .catch(() => {
        if (cancelled || started !== generation.current) return;
        dispatch({ type: 'failed' });
      });
    return () => {
      cancelled = true;
    };
  }, [paneId, props.live, request, store]);

  useEffect(() => {
    if (live === 'open' && loadState === 'failed') reload();
  }, [live]);

  // 没有对话记录时终端是默认视图；弹出确认后回到对话页，用确认卡片处理。
  useEffect(() => {
    if (loadState === 'ready' && reason && isBlocked && page.preferChat && view === 'terminal') dispatch({ type: 'blocked' });
  }, [loadState, reason, isBlocked, page.preferChat, view]);

  useEffect(() => () => {
    props.live.watch(null, false);
    if (activity.peek()?.paneId === paneId) activity.value = null;
    if (suggestion.peek()?.paneId === paneId) suggestion.value = null;
    if (pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
  }, [paneId, props.live]);

  useEffect(() => {
    if (showScreen && activity.peek()?.paneId === paneId) activity.value = null;
    if (showScreen && suggestion.peek()?.paneId === paneId) suggestion.value = null;
    if (showScreen && pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
  }, [paneId, showScreen]);

  // 页面加载完或视图变化后重新订阅
  useEffect(() => {
    props.live.watch(paneId, showScreen, shown, viewport);
  }, [paneId, props.live, store, showScreen, viewport, loadState, reason, agentId]);

  // 指令面板收起：之前等着切终端的，现在切
  useEffect(() => {
    if (!viewport) dispatch({ type: 'panelClosed' });
  }, [viewport]);

  /**
   * 取上一页，先不放进列表：返回的函数由界面挑好时机再调用。
   * 等待期间重新加载过、跳到别的提问或记录已被裁掉时，它什么也不做并返回 false。
   */
  async function loadOlder(): Promise<(() => boolean) | null> {
    const b = store.before.peek();
    const cursor = store.cursor();
    if (b === null || !cursor) return null;
    const started = generation.current;
    const jump = jumps.current;
    const current = () => started === generation.current && jump === jumps.current && store.before.peek() === b;
    try {
      const r = await api.chat(paneId, { before: b, transcriptId: cursor.transcriptId });
      if (r.mode !== 'chat' || !current()) return null;
      return () => {
        if (!current()) return false;
        store.prependOlder(r);
        return r.before !== b;
      };
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'transcript_changed') throw err;
      if (started === generation.current) reload();
      return null;
    }
  }

  async function jumpTo(target: { id: string; offset: number; transcriptId: string }): Promise<'local' | 'loaded' | 'reloaded' | 'stale'> {
    jumps.current++;
    const cursor = store.cursor();
    if (cursor?.transcriptId === target.transcriptId && store.hasItem(target.id)) {
      return 'local';
    }
    const started = ++generation.current;
    try {
      const r = await api.chat(paneId, { from: target.offset, transcriptId: target.transcriptId });
      if (started !== generation.current) return 'stale';
      if (r.mode === 'chat') {
        store.setAnchored(r);
        const current = latestView.current;
        props.live.watch(paneId, current.showScreen, shown, current.viewport);
        return 'loaded';
      }
      reload();
      return 'reloaded';
    } catch (err) {
      if (err instanceof ApiError && err.code === 'transcript_changed') {
        if (started === generation.current) reload();
        return 'reloaded';
      }
      throw err;
    }
  }

  return { page, store, reload, loadOlder, jumpTo, request, showScreen, dispatch, live };
}
