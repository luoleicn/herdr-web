import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import type { AgentPage, AgentSummary } from '../shared/types';
import { api, ApiError } from './api';
import { ChatStore } from './chat-store';
import type { LiveHandle } from './live';
import { activity, liveState, onChat, pendingInputs, screen } from './state';
import { initialPageState, pageReducer, returnsToChat } from './agent-page-state';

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
  const [request, setRequest] = useState(0);
  // 已经为哪个列表状态重新加载过一次对话：避免同一状态下反复加载
  const chatReloadKey = useRef<string | null>(null);
  const live = liveState.value;
  const probeKey = `${live}|${agent?.status ?? ''}|${agent?.title ?? ''}|${agent?.chatMode ?? ''}|${agent?.codexThread ?? ''}`;
  const lastProbeKey = useRef(probeKey);
  const blocked = useRef(false);
  blocked.current = agent?.status === 'blocked';

  function reload() {
    generation.current++;
    store.end.value = null;
    if (screen.peek()?.paneId === paneId) screen.value = null;
    if (pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
    dispatch({ type: 'reload' });
    setRequest((n) => n + 1);
  }

  useEffect(() => onChat((m) => {
    if (m.paneId !== paneId || store.end.peek() === null) return;
    if (m.type === 'chat_reset') reload();
    else store.upsert(m.items, m.end);
  }), [paneId, store]);

  useEffect(() => {
    let cancelled = false;
    const started = generation.current;
    const first = firstPage.current ?? api.chat(paneId);
    firstPage.current = undefined;
    first
      .then((r) => {
        if (cancelled || started !== generation.current) return;
        const current = latestView.current;
        if (r.mode === 'chat') {
          store.setInitial(r);
          props.live.watch(paneId, current.showScreen, () => store.cursor(), current.viewport);
        }
        dispatch({ type: 'loaded', page: r, agentId: r.agentId, panelOpen: current.viewport, blocked: blocked.current });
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

  // 页面打开后，窗格的对话可能才确认下来（例如发出第一条消息之后）。列表说能看对话、页面却还停在终端时重新加载一次；
  // 按当前状态判断，而不是只看"终端变成对话"那一下：/chat 的回复可能比列表的变化晚到。
  useEffect(() => {
    if (loadState === 'ready' && reason && blocked.current && page.preferChat && view === 'terminal') {
      dispatch({ type: 'chatConfirmed' });
    }
    // 自动审批不订阅对话记录，依靠现有列表更新发现切换和新的待确认请求。
    if (loadState === 'ready' && agent?.kind === 'codex' &&
        (agent.codexThread === 'review' || reason === 'codexReview') &&
        (agent.codexThread !== 'review' || reason !== 'codexReview' || (agentId !== null) !== blocked.current) &&
        chatReloadKey.current !== probeKey) {
      chatReloadKey.current = probeKey;
      reload();
      return;
    }
    if (agent?.chatMode === 'chat' && reason && loadState === 'ready' && chatReloadKey.current !== probeKey) {
      chatReloadKey.current = probeKey;
      dispatch({ type: 'chatConfirmed' });
      reload();
      return;
    }
    if (loadState !== 'ready' || agentId !== null) {
      lastProbeKey.current = probeKey;
      return;
    }
    if (probeKey === lastProbeKey.current) return;
    lastProbeKey.current = probeKey;
    if (live === 'offline' || live === 'paused' || live === 'hidden' || live === 'unauthorized') return;
    let cancelled = false;
    const started = generation.current;
    void api.chat(paneId).then((r) => {
      if (cancelled || started !== generation.current) return;
      const current = latestView.current;
      if (r.mode === 'chat') {
        store.setInitial(r);
        const switchChat = returnsToChat(latestPage.current, current.viewport);
        props.live.watch(paneId, switchChat ? false : current.showScreen, () => store.cursor(), current.viewport);
      }
      dispatch({ type: 'probed', page: r, agentId: r.agentId, panelOpen: current.viewport });
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [agent?.chatMode, loadState, agentId, probeKey, live, paneId, props.live, reason, store, page.preferChat]);

  useEffect(() => () => {
    props.live.watch(null, false);
    if (activity.peek()?.paneId === paneId) activity.value = null;
    if (pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
  }, [paneId, props.live]);

  useEffect(() => {
    if (showScreen && activity.peek()?.paneId === paneId) activity.value = null;
    if (showScreen && pendingInputs.peek()?.paneId === paneId) pendingInputs.value = null;
    props.live.watch(paneId, showScreen, () => store.cursor(), viewport);
  }, [paneId, props.live, store, showScreen, viewport]);

  // 指令面板收起：之前等着切终端的，现在切
  useEffect(() => {
    if (!viewport) dispatch({ type: 'panelClosed' });
  }, [viewport]);

  async function loadOlder(): Promise<boolean> {
    const b = store.before.peek();
    const cursor = store.cursor();
    if (b === null || !cursor) return false;
    const started = generation.current;
    try {
      const r = await api.chat(paneId, { before: b, transcriptId: cursor.transcriptId });
      if (r.mode === 'chat' && started === generation.current && store.before.peek() === b) {
        store.prependOlder(r);
        return r.before !== b;
      }
      return false;
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'transcript_changed') throw err;
      if (started === generation.current) reload();
      return false;
    }
  }

  async function jumpTo(target: { id: string; offset: number; transcriptId: string }): Promise<'local' | 'loaded' | 'reloaded' | 'stale'> {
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
        props.live.watch(paneId, current.showScreen, () => store.cursor(), current.viewport);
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
