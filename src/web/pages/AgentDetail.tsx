import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentSummary, ClientKey } from '../../shared/types';
import { agentTargetError, api, ApiError } from '../api';
import { kindName, statusLabel } from '../agents-view';
import { ChatStore } from '../chat-store';
import type { LiveHandle } from '../live';
import { navigate } from '../router';
import { activity, liveState, onChat, screen, snapshot } from '../state';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { TerminalView } from '../components/TerminalView';
import { WorkingBubble } from '../components/WorkingBubble';

export function AgentDetail(props: { paneId: string; agent: AgentSummary | null; live: LiveHandle }) {
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const [reason, setReason] = useState('');
  const [agentId, setAgentId] = useState<string | null>(null);
  const [followupError, setFollowupError] = useState('');
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const latestView = useRef(view);
  latestView.current = view;
  const generation = useRef(0);
  const [request, setRequest] = useState(0);
  const previousChatMode = useRef(agent?.chatMode);
  const preferChat = useRef(true);
  const live = liveState.value;

  function reload() {
    generation.current++;
    store.end.value = null;
    setAgentId(null);
    setReason('');
    if (screen.peek()?.paneId === paneId) screen.value = null;
    setLoadState('loading');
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
    api
      .chat(paneId)
      .then((r) => {
        if (cancelled || started !== generation.current) return;
        setAgentId(r.agentId);
        if (r.mode === 'chat') {
          setReason('');
          store.setInitial(r);
          props.live.watch(paneId, latestView.current === 'terminal', () => store.cursor());
        } else {
          setReason(r.reason);
          setView('terminal');
        }
        setLoadState('ready');
      })
      .catch((err) => {
        if (cancelled || started !== generation.current) return;
        if (err instanceof ApiError && err.code === 'transcript_limit') {
          setReason('这段对话超出读取上限，可切换到终端查看');
        }
        setLoadState('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [paneId, props.live, request, store]);

  useEffect(() => {
    if (live === 'open' && loadState === 'failed') reload();
  }, [live]);

  // An unnamed Codex pane can acquire its thread title after this page opens.
  useEffect(() => {
    const mode = agent?.chatMode;
    if (mode === 'chat' && previousChatMode.current !== 'chat' && reason && loadState === 'ready') {
      if (preferChat.current) setView('chat');
      reload();
    }
    previousChatMode.current = mode;
  }, [agent?.chatMode]);

  useEffect(() => () => {
    props.live.watch(null, false);
    if (activity.peek()?.paneId === paneId) activity.value = null;
  }, [paneId, props.live]);

  useEffect(() => {
    if (view === 'terminal' && activity.peek()?.paneId === paneId) activity.value = null;
    props.live.watch(paneId, view === 'terminal', () => store.cursor());
  }, [paneId, props.live, store, view]);

  // 进入终端视图或 agent 停下来等确认时，先主动拉一次画面，不等实时推送。
  const blocked = agent?.status === 'blocked';
  useEffect(() => {
    if (screen.value?.paneId !== paneId) screen.value = null;
    if (view !== 'terminal' && !blocked) return;
    let cancelled = false;
    api
      .screen(paneId)
      .then((snap) => {
        if (!cancelled) screen.value = snap;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paneId, view, blocked, request]);

  const scr = screen.value?.paneId === paneId ? screen.value : null;
  const dialog = blocked ? scr?.dialog ?? null : null;
  function target(): string {
    if (!agentId) throw new ApiError(409, 'agent_unverified');
    return agentId;
  }
  const sendKey = async (k: ClientKey) => void (await api.keys(paneId, [k], target()));
  const herdrState = snapshot.value?.herdr ?? null;
  const showBanner = live === 'paused' || live === 'offline' || (herdrState !== null && herdrState !== 'ok');

  const kind = agent?.kind ?? '';
  const name = kindName(kind || 'agent');
  const working = agent?.status === 'working';
  const currentActivity = activity.value;
  const details = currentActivity?.paneId === paneId ? currentActivity.activity : null;
  const footer = useMemo(() => working ? <WorkingBubble activity={details} /> : null, [working, details]);

  return (
    <div class="detail">
      <div class="dh">
        <button class="back" aria-label="返回" onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div class="mid">
          <div class="t">{agent?.title ?? paneId}</div>
          <div class="p">{agent ? `${name} · ${agent.cwdName}` : '这个 agent 已经不在了'}</div>
        </div>
        {agent && <span class={`pill ${agent.status}`}>{statusLabel(agent.status)}</span>}
      </div>
      {showBanner && (
        <div class="detail-banner">
          <ConnectionBanner live={live} herdr={herdrState} displayName="" onResume={() => props.live.resume()} />
        </div>
      )}
      {!dialog && followupError && <div class="comp-error" role="alert">{followupError}</div>}
      <div class="seg">
        <button class={view === 'chat' ? 'on' : ''} onClick={() => { preferChat.current = true; setView('chat'); }}>
          对话
        </button>
        <button class={view === 'terminal' ? 'on' : ''} onClick={() => { preferChat.current = false; setView('terminal'); }}>
          终端
        </button>
      </div>
      {view === 'chat' ? (
        reason ? (
          <div class="msgs">
            <div class="div">{reason}</div>
          </div>
        ) : loadState === 'ready' ? (
          <ChatView
            items={store.items.value}
            before={store.before.value}
            trimmed={store.trimmed.value}
            onReload={reload}
            footer={footer}
            onLoadOlder={async () => {
              const b = store.before.peek();
              const cursor = store.cursor();
              if (b === null || !cursor) return;
              const started = generation.current;
              try {
                const r = await api.chat(paneId, { before: b, transcriptId: cursor.transcriptId });
                if (r.mode === 'chat' && started === generation.current && store.before.peek() === b) store.prependOlder(r);
              } catch (err) {
                if (!(err instanceof ApiError) || err.code !== 'transcript_changed') throw err;
                if (started === generation.current) reload();
              }
            }}
          />
        ) : (
          <div class="msgs">
            {loadState === 'failed'
              ? <button class="div" onClick={reload}>加载失败，点此重试</button>
              : <div class="div">加载中…</div>}
          </div>
        )
      ) : (
        <TerminalView
          snapshot={scr}
          note={reason}
          onKey={sendKey}
          onText={async (t) => void (await api.text(paneId, t, target()))}
        />
      )}
      {view === 'chat' &&
        (dialog ? (
          <ConfirmSheet
            key={`${scr?.revision ?? ''}|${JSON.stringify(dialog)}`}
            dialog={dialog}
            agentKind={kind}
            onChoose={async (key) =>
              void (await api.keys(paneId, [key as ClientKey], target(), { title: dialog.title, detail: dialog.detail }))
            }
            onRejectWithMessage={async (text) => {
              setFollowupError('');
              try {
                await api.reject(paneId, text, target(), { title: dialog.title, detail: dialog.detail });
              } catch (err) {
                setFollowupError(agentTargetError(err) ?? '换一种做法失败，请检查终端');
                throw err;
              }
            }}
            onOpenTerminal={() => setView('terminal')}
          />
        ) : (
          <Composer
            placeholder={`给 ${name} 发消息…`}
            working={working}
            onSend={async (text) => void (await api.prompt(paneId, text, target()))}
            onInterrupt={async () => sendKey('Esc')}
          />
        ))}
    </div>
  );
}
