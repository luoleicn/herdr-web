import { useEffect, useMemo, useState } from 'preact/hooks';
import type { AgentSummary } from '../../shared/types';
import { api } from '../api';
import { kindName, statusLabel } from '../agents-view';
import { ChatStore } from '../chat-store';
import type { LiveHandle } from '../live';
import { navigate } from '../router';
import { onChat } from '../state';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';

export function AgentDetail(props: { paneId: string; agent: AgentSummary | null; live: LiveHandle }) {
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  const [view, setView] = useState<'chat' | 'terminal'>('chat');
  const [reason, setReason] = useState('');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setReason('');
    api
      .chat(paneId)
      .then((r) => {
        if (cancelled) return;
        if (r.mode === 'chat') store.setInitial(r);
        else {
          setReason(r.reason);
          setView('terminal');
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
  }, [paneId]);

  useEffect(() => {
    props.live.watch(paneId, view === 'terminal');
  }, [paneId, view]);
  useEffect(() => () => props.live.watch(null, false), []);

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
        <div class="msgs">
          {reason && <div class="div">{reason}</div>}
        </div>
      )}
      <Composer
        placeholder={`给 ${name} 发消息…`}
        working={agent?.status === 'working'}
        onSend={async (text) => void (await api.prompt(paneId, text))}
        onInterrupt={async () => void (await api.keys(paneId, ['Esc']))}
      />
    </div>
  );
}
