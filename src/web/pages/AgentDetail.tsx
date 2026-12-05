import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentSummary, ClientKey } from '../../shared/types';
import { api } from '../api';
import { kindName, statusLabel } from '../agents-view';
import { ChatStore } from '../chat-store';
import type { LiveHandle } from '../live';
import { navigate } from '../router';
import { liveState, onChat, screen, snapshot } from '../state';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { TerminalView } from '../components/TerminalView';

export function AgentDetail(props: { paneId: string; agent: AgentSummary | null; live: LiveHandle }) {
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const [reason, setReason] = useState('');
  const [loaded, setLoaded] = useState(false);

  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    let cancelled = false;
    if (reloads === 0) {
      setLoaded(false);
      setReason('');
    }
    api
      .chat(paneId)
      .then((r) => {
        if (cancelled) return;
        if (r.mode === 'chat') store.setInitial(r);
        else {
          setReason(r.reason);
          if (reloads === 0) setView('terminal');
        }
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
    const off = onChat((id, items) => {
      if (id === paneId) store.upsert(items);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [paneId, reloads]);

  // 连接重新建立（从后台回来、暂停后继续、断线重连）时重新拉一次，补上离开期间的变化
  const opens = useRef(0);
  const live = liveState.value;
  useEffect(() => {
    if (live !== 'open') return;
    opens.current += 1;
    if (opens.current > 1) setReloads((n) => n + 1);
  }, [live]);

  useEffect(() => {
    props.live.watch(paneId, view === 'terminal');
  }, [paneId, view]);
  useEffect(() => () => props.live.watch(null, false), []);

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
  }, [paneId, view, blocked]);

  const scr = screen.value?.paneId === paneId ? screen.value : null;
  const dialog = blocked ? scr?.dialog ?? null : null;
  const sendKey = async (k: ClientKey) => void (await api.keys(paneId, [k]));
  const herdrState = snapshot.value?.herdr ?? null;
  const showBanner = live === 'paused' || live === 'offline' || (herdrState !== null && herdrState !== 'ok');

  const kind = agent?.kind ?? '';
  const name = kindName(kind || 'agent');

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
      <div class="seg">
        <button class={view === 'chat' ? 'on' : ''} onClick={() => setView('chat')}>
          对话
        </button>
        <button class={view === 'terminal' ? 'on' : ''} onClick={() => setView('terminal')}>
          终端
        </button>
      </div>
      {view === 'chat' ? (
        reason ? (
          <div class="msgs">
            <div class="div">{reason}</div>
          </div>
        ) : loaded ? (
          <ChatView
            items={store.items.value}
            before={store.before.value}
            onLoadOlder={async () => {
              const b = store.before.value;
              if (b === null) return;
              const r = await api.chat(paneId, b);
              if (r.mode === 'chat') store.prependOlder(r);
            }}
          />
        ) : (
          <div class="msgs">
            <div class="div">加载中…</div>
          </div>
        )
      ) : (
        <TerminalView
          snapshot={scr}
          note={reason}
          onKey={(k) => void sendKey(k).catch(() => undefined)}
          onText={async (t) => void (await api.text(paneId, t))}
        />
      )}
      {view === 'chat' &&
        (dialog ? (
          <ConfirmSheet
            key={`${scr?.revision ?? ''}|${JSON.stringify(dialog)}`}
            dialog={dialog}
            agentKind={kind}
            onChoose={async (key) =>
              void (await api.keys(paneId, [key as ClientKey], { title: dialog.title, detail: dialog.detail }))
            }
            onRejectWithMessage={async (text) => void (await api.reject(paneId, text))}
            onOpenTerminal={() => setView('terminal')}
          />
        ) : (
          <Composer
            placeholder={`给 ${name} 发消息…`}
            working={agent?.status === 'working'}
            onSend={async (text) => void (await api.prompt(paneId, text))}
            onInterrupt={async () => sendKey('Esc')}
          />
        ))}
    </div>
  );
}
