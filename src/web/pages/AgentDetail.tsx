import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentSummary, ClientKey, ScreenSnapshot } from '../../shared/types';
import { agentTargetError, api, ApiError, OfflineError } from '../api';
import { kindName, statusLabel } from '../agents-view';
import { ChatStore } from '../chat-store';
import type { LiveHandle } from '../live';
import { navigate } from '../router';
import { slashCommand } from '../slash-command';
import { activity, liveState, onChat, screen, snapshot } from '../state';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { TerminalView } from '../components/TerminalView';
import { WorkingBubble } from '../components/WorkingBubble';

function matchingScreen(snap: ScreenSnapshot | null, paneId: string, viewport: boolean) {
  return snap?.paneId === paneId && (snap.viewport === true) === viewport ? snap : null;
}

export function AgentDetail(props: { paneId: string; agent: AgentSummary | null; live: LiveHandle }) {
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const [command, setCommand] = useState<{ name: string; uncertain: boolean } | null>(null);
  const [reason, setReason] = useState('');
  const [agentId, setAgentId] = useState<string | null>(null);
  const [followupError, setFollowupError] = useState('');
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const viewport = command !== null;
  const latestWatch = useRef({ view, viewport });
  latestWatch.current = { view, viewport };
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
          const current = latestWatch.current;
          props.live.watch(paneId, current.view === 'terminal', () => store.cursor(), current.viewport);
        } else {
          setReason(r.reason);
          setView('terminal');
        }
        setLoadState('ready');
      })
      .catch(() => {
        if (cancelled || started !== generation.current) return;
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
    props.live.watch(paneId, view === 'terminal', () => store.cursor(), viewport);
  }, [paneId, props.live, store, view, viewport]);

  // 进入终端视图或 agent 停下来等确认时，先主动拉一次画面，不等实时推送。
  const blocked = agent?.status === 'blocked';
  useEffect(() => {
    if (screen.peek()?.paneId !== paneId) screen.value = null;
    if (view !== 'terminal' && !blocked) return;
    let cancelled = false;
    const before = screen.peek();
    api
      .screen(paneId, viewport)
      .then((snap) => {
        if (cancelled || !matchingScreen(snap, paneId, viewport)) return;
        const current = matchingScreen(screen.peek(), paneId, viewport);
        if (!current || current === before || current.revision < snap.revision) screen.value = snap;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paneId, view, blocked, request, command]);

  const scr = matchingScreen(screen.value, paneId, viewport);
  const dialog = blocked ? scr?.dialog ?? null : null;
  function target(): string {
    if (!agentId) throw new ApiError(409, 'agent_unverified');
    return agentId;
  }

  function openView(next: 'chat' | 'terminal') {
    preferChat.current = next === 'chat';
    setCommand(null);
    setView(next);
  }

  async function sendInput(text: string, fromTerminal = false) {
    const name = slashCommand(text);
    const id = target();
    const send = name === '/' || (fromTerminal && !name) ? api.text : api.prompt;
    let uncertain = false;
    try {
      await send(paneId, name ? text.trim() : text, id);
    } catch (err) {
      if (!name || !(err instanceof OfflineError || (err instanceof ApiError && err.code === 'agent_outcome_unknown'))) throw err;
      uncertain = true;
    }
    if (name) {
      preferChat.current = false;
      setCommand({ name, uncertain });
      setView('terminal');
    }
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
      {command?.uncertain && <div class="comp-error" role="alert">指令发送结果未确认，请查看终端</div>}
      <div class="seg">
        <button class={view === 'chat' ? 'on' : ''} onClick={() => openView('chat')}>
          对话
        </button>
        <button class={view === 'terminal' ? 'on' : ''} onClick={() => openView('terminal')}>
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
            transcriptLimited={store.transcriptLimited.value}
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
          command={command?.name}
          onKey={sendKey}
          onText={(text) => sendInput(text, true)}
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
            onOpenTerminal={() => openView('terminal')}
          />
        ) : (
          <Composer
            placeholder={`给 ${name} 发消息…`}
            working={working}
            onSend={sendInput}
            onInterrupt={async () => sendKey('Esc')}
          />
        ))}
    </div>
  );
}
