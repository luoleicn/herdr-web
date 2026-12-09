import { t, terminalReasonText } from '../locale';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import type { AgentSummary, ClientKey, ScreenSnapshot } from '../../shared/types';
import { agentTargetError, api, ApiError, isStaleAgentError, OfflineError } from '../api';
import { kindName, statusLabel, turnDuration, turnLine } from '../agents-view';
import { ChatStore } from '../chat-store';
import type { LiveHandle } from '../live';
import { navigate } from '../router';
import { codexInputVisible, codexModelMenu, slashCommand } from '../../shared/slash-command';
import { activity, liveState, onChat, screen, snapshot } from '../state';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { ChangesSheet } from '../components/ChangesSheet';
import { editCounts } from '../changes';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { TerminalView } from '../components/TerminalView';
import { WorkingBubble } from '../components/WorkingBubble';
import { takeHandoff } from '../launch-handoff';
import { initialPageState, pageReducer, returnsToChat } from '../agent-page-state';

function matchingScreen(snap: ScreenSnapshot | null, paneId: string, viewport: boolean) {
  return snap?.paneId === paneId && (snap.viewport === true) === viewport ? snap : null;
}

/** 运行中固定在标题栏下面：第几步 · 最新动作 · 用时。翻看历史时也在。 */
function TurnLine({ agent }: { agent: AgentSummary }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const text = [turnLine(agent), turnDuration(agent.turn?.startedAt ?? null, now)].filter(Boolean).join(' · ');
  return text ? <div class="turn-line">{text}</div> : null;
}

export function AgentDetail(props: { paneId: string; agent: AgentSummary | null; live: LiveHandle }) {
  // 刚从「新建 agent」过来：顶部提示一次，没发出去的第一条消息放进输入框
  const [handoff] = useState(() => takeHandoff(props.paneId));
  const [notice, setNotice] = useState(handoff?.notice ?? null);
  // 草稿只用一次：输入框会随审批框、命令面板卸载再挂载，不能让已经发过的草稿再出现
  const [draft, setDraft] = useState(handoff?.draft ?? null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [insert, setInsert] = useState<{ text: string; n: number } | null>(null);
  const { paneId, agent } = props;
  const store = useMemo(() => new ChatStore(), [paneId]);
  // 加载状态和对话/终端视图的切换规则见 agent-page-state.ts
  const [page, dispatch] = useReducer(pageReducer, initialPageState);
  const { view, reason, agentId, load: loadState } = page;
  const latestPage = useRef(page);
  latestPage.current = page;
  const [command, setCommand] = useState<{ name: string; outcome: 'sent' | 'unknown' | 'needs-input'; model: boolean } | null>(null);
  const agentIdRef = useRef<string | null>(null);
  agentIdRef.current = agentId;
  const [followupError, setFollowupError] = useState('');
  const [followupStale, setFollowupStale] = useState(false);
  const viewport = command !== null;
  const showScreen = view === 'terminal' || viewport;
  const latestView = useRef({ view, viewport, showScreen, command });
  latestView.current = { view, viewport, showScreen, command };
  const modelMenuSeen = useRef<typeof command>(null);
  // 单发 "/" 只打开 agent 的指令菜单；没在菜单里确认（回车/Tab）就离开时，要把输入框里的 "/" 删掉
  const slashChosen = useRef(false);
  const generation = useRef(0);
  const [request, setRequest] = useState(0);
  // 已经为哪个列表状态重新加载过一次对话：避免同一状态下反复加载
  const chatReloadKey = useRef<string | null>(null);
  const live = liveState.value;
  const probeKey = `${live}|${agent?.status ?? ''}|${agent?.title ?? ''}|${agent?.chatMode ?? ''}`;
  const lastProbeKey = useRef(probeKey);

  function reload() {
    generation.current++;
    store.end.value = null;
    if (screen.peek()?.paneId === paneId) screen.value = null;
    dispatch({ type: 'reload' });
    setRequest((n) => n + 1);
  }

  function reconfirm() {
    setCommand(null);
    setFollowupError('');
    setFollowupStale(false);
    reload();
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
        const current = latestView.current;
        if (r.mode === 'chat') {
          store.setInitial(r);
          props.live.watch(paneId, current.showScreen, () => store.cursor(), current.viewport);
        }
        dispatch({ type: 'loaded', page: r, agentId: r.agentId, panelOpen: current.viewport });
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
  }, [agent?.chatMode, loadState, agentId, probeKey, live, paneId, props.live, reason, store]);

  useEffect(() => () => {
    clearBareSlash(latestView.current.command);
    latestView.current.command = null;
    props.live.watch(null, false);
    if (activity.peek()?.paneId === paneId) activity.value = null;
  }, [paneId, props.live]);

  useEffect(() => {
    if (showScreen && activity.peek()?.paneId === paneId) activity.value = null;
    props.live.watch(paneId, showScreen, () => store.cursor(), viewport);
  }, [paneId, props.live, store, showScreen, viewport]);

  // 打开指令结果、终端或确认卡片时，先主动拉一次画面。
  const blocked = agent?.status === 'blocked';
  async function refreshScreen(viewport: boolean, active: () => boolean) {
    const before = screen.peek();
    const snap = await api.screen(paneId, viewport);
    if (!active() || !matchingScreen(snap, paneId, viewport)) return;
    const current = matchingScreen(screen.peek(), paneId, viewport);
    if (current && current !== before && current.revision >= snap.revision) return current;
    screen.value = snap;
    return snap;
  }

  useEffect(() => {
    if (screen.peek()?.paneId !== paneId) screen.value = null;
    if (!showScreen && !blocked) return;
    let cancelled = false;
    void refreshScreen(viewport, () => !cancelled).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paneId, showScreen, viewport, blocked, request, command]);

  // 指令面板收起：之前等着切终端的，现在切
  useEffect(() => {
    if (!command) dispatch({ type: 'panelClosed' });
  }, [command]);

  // agent 弹出确认时让出位置给确认卡片；此时不发任何按键，免得落到确认框上
  useEffect(() => {
    if (blocked && command) setCommand(null);
  }, [blocked, command]);

  const scr = matchingScreen(screen.value, paneId, viewport);
  const dialog = blocked && !command ? scr?.dialog ?? null : null;
  const codexModel = command?.model && agent?.kind === 'codex';
  const modelMenu = codexModel && scr ? codexModelMenu(scr.text) : null;
  const commandNotice = command?.outcome === 'needs-input'
    ? t('codexExit')
    : codexModel && !modelMenu ? t('waitModel') : '';

  useEffect(() => {
    if (!command || agent?.kind !== 'codex' || !scr) return;
    if (modelMenu) modelMenuSeen.current = command;
    // 回到空输入框就收起：/model 选完或取消，或者任何指令在提示"请按 Esc"后用户已按了 Esc
    const done = codexModel && modelMenuSeen.current === command;
    if ((done || command.outcome === 'needs-input') && !modelMenu && codexInputVisible(scr.text)) {
      setCommand((open) => open === command ? null : open);
    }
  }, [command, agent?.kind, codexModel, modelMenu, scr]);

  function target(): string {
    if (!agentId) throw new ApiError(409, 'agent_unverified');
    return agentId;
  }

  function clearBareSlash(open: typeof command) {
    if (open?.name !== '/' || open.outcome !== 'sent' || slashChosen.current || !agentIdRef.current) return;
    void api.keys(paneId, ['Backspace'], agentIdRef.current).catch(() => undefined);
  }

  function closeCommand() {
    clearBareSlash(command);
    setCommand(null);
  }

  function openView(next: 'chat' | 'terminal') {
    closeCommand();
    dispatch({ type: 'chose', view: next });
  }

  async function sendInput(text: string, fromTerminal = false, attachments?: string[]) {
    // 终端输入框只打字、不按回车（回车键在按键栏里），也不进入指令面板
    if (fromTerminal) return void (await api.text(paneId, text, target()));
    // 带附件的消息不会是指令：输入框已拦下 / 开头的文字
    if (attachments?.length) return void (await api.prompt(paneId, text, target(), attachments));
    const name = slashCommand(text);
    const id = target();
    const send = name === '/' ? api.text : api.prompt;
    let outcome: 'sent' | 'unknown' | 'needs-input' = 'sent';
    try {
      await send(paneId, name ? text.trim() : text, id);
    } catch (err) {
      if (!name) throw err;
      if (err instanceof OfflineError || (err instanceof ApiError && err.code === 'agent_outcome_unknown')) outcome = 'unknown';
      else if (err instanceof ApiError && err.code === 'agent_command_needs_input') outcome = 'needs-input';
      else throw err;
    }
    if (name && latestView.current.view === 'chat') {
      if (matchingScreen(screen.peek(), paneId, true)) screen.value = null;
      slashChosen.current = false;
      setCommand({ name, outcome, model: text.trim() === '/model' });
    }
  }

  const sendKey = async (k: ClientKey) => void (await api.keys(paneId, [k], target()));
  async function sendMenuKey(key: ClientKey) {
    const previous = matchingScreen(screen.peek(), paneId, true);
    // 先记下来：收起可能在这次按键的请求返回之前发生
    if (key === 'Enter' || key === 'Tab') slashChosen.current = true;
    await sendKey(key);
    const active = () => latestView.current.command === command;
    if (!active()) return;
    const current = matchingScreen(screen.peek(), paneId, true);
    if (current && current.text !== previous?.text) return;
    try {
      const refreshed = await refreshScreen(true, active);
      if ((key === 'Esc' || key === 'Enter') && refreshed?.text === previous?.text && active()) {
        return t('keySent');
      }
    } catch {
      if (active()) return t('keySentNoScreen');
    }
  }
  const herdrState = snapshot.value?.herdr ?? null;
  const showBanner = live === 'paused' || live === 'offline' || (herdrState !== null && herdrState !== 'ok');

  const kind = agent?.kind ?? '';
  const name = kindName(kind || 'agent');
  const working = agent?.status === 'working';
  const currentActivity = activity.value;
  const details = currentActivity?.paneId === paneId ? currentActivity.activity : null;
  // 「改动」入口：这一轮用编辑工具改过文件，或这一轮的开头还没加载、不知道有没有改
  const counts = editCounts(store.items.value, store.before.value);
  const canShowChanges = (agent?.kind === 'claude' || agent?.kind === 'codex') && !reason && loadState === 'ready';
  const showChanges = canShowChanges && (counts === null || counts.files > 0);
  const edited = showChanges && counts ? counts : null;
  const footer = useMemo(() => {
    if (working) return <WorkingBubble activity={details} />;
    if (!edited) return null;
    return (
      <button type="button" class="changes-card" onClick={() => setChangesOpen(true)}>
        <span>{t('changesEntry', { files: edited.files })}</span>
        <span class="n mono">{`+${edited.added} −${edited.removed}`}</span>
        <span class="go">{t('changesView')}</span>
      </button>
    );
  }, [working, details, edited?.files, edited?.added, edited?.removed]);

  return (
    <div class="detail">
      <div class="dh">
        <button class="back" aria-label={t('back')} onClick={() => navigate('#/')}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div class="mid">
          <div class="t">{agent?.title ?? paneId}</div>
          <div class="p">{agent ? `${name} · ${agent.cwdName}` : t('agentGone')}</div>
        </div>
        {agent && <span class={`pill ${agent.status}`}>{statusLabel(agent.status)}</span>}
      </div>
      {working && agent?.turn && <TurnLine agent={agent} />}
      {notice && (
        <div class="launch-notice" role="status">
          <span>{notice}</span>
          <button type="button" aria-label={t('closeNotice')} onClick={() => setNotice(null)}>×</button>
        </div>
      )}
      {showBanner && (
        <div class="detail-banner">
          <ConnectionBanner live={live} herdr={herdrState} displayName="" onResume={() => props.live.resume()} />
        </div>
      )}
      {!dialog && followupError && (
        <div class="comp-error" role="alert">
          <span>{followupError}</span>
          {followupStale && (
            <button type="button" class="reconfirm-btn" onClick={reconfirm}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      )}
      {command?.outcome === 'unknown' && <div class="comp-error" role="alert">{t('commandUnknown')}</div>}
      <div class="seg">
        <button class={view === 'chat' ? 'on' : ''} aria-pressed={view === 'chat'} onClick={() => openView('chat')}>
          {t('chat')}
        </button>
        <button class={view === 'terminal' ? 'on' : ''} aria-pressed={view === 'terminal'} onClick={() => openView('terminal')}>
          {t('terminal')}
        </button>
      </div>
      {view === 'chat' && showChanges && (
        <button type="button" class="changes-entry" onClick={() => setChangesOpen(true)}>
          <span>{counts ? t('changesEntry', { files: counts.files }) : t('changesEntryUnknown')}</span>
          {counts && <span class="n mono">{`+${counts.added} −${counts.removed}`}</span>}
          <span class="go" aria-hidden="true">›</span>
        </button>
      )}
      {view === 'chat' ? (
        reason ? (
          <div class="msgs">
            <div class="div">{terminalReasonText(reason)}</div>
          </div>
        ) : loadState === 'ready' ? (
          <ChatView
            paneId={paneId}
            items={store.items.value}
            before={store.before.value}
            trimmed={store.trimmed.value}
            transcriptLimited={store.transcriptLimited.value}
            newer={store.newer.value}
            onReload={reload}
            onAtBottom={() => store.followLive()}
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
              ? <button class="div" onClick={reload}>{t('loadRetry')}</button>
              : <div class="div">{t('loading')}</div>}
          </div>
        )
      ) : (
        <TerminalView
          key="terminal-main"
          snapshot={scr}
          note={terminalReasonText(reason)}
          disabled={loadState === 'loading'}
          onKey={sendKey}
          onText={(text) => sendInput(text, true)}
          onReconfirm={reconfirm}
        />
      )}
      {view === 'chat' &&
        (command ? (
          <TerminalView
            key="command-panel"
            snapshot={modelMenu && scr ? { ...scr, text: modelMenu } : scr}
            command={commandNotice ? t('codexScreen') : command.name}
            notice={commandNotice}
            wrap={Boolean(modelMenu)}
            disabled={loadState === 'loading'}
            onKey={sendMenuKey}
            onClose={closeCommand}
            onReconfirm={reconfirm}
          />
        ) : dialog ? (
          <ConfirmSheet
            key={JSON.stringify(dialog)}
            dialog={dialog}
            agentKind={kind}
            onChoose={async (key) =>
              void (await api.keys(paneId, [key as ClientKey], target(), { title: dialog.title, detail: dialog.detail }))
            }
            onAnswer={async (key, text) => void (await api.answer(paneId, key, text, target(), { title: dialog.title, detail: dialog.detail }))}
            onSubmit={async (text) => void (await api.submit(paneId, target(), { title: dialog.title, detail: dialog.detail }, text))}
            onRejectWithMessage={async (text) => {
              setFollowupError('');
              setFollowupStale(false);
              try {
                await api.reject(paneId, text, target(), { title: dialog.title, detail: dialog.detail });
              } catch (err) {
                setFollowupError(agentTargetError(err) ?? t('followupFailed'));
                setFollowupStale(isStaleAgentError(err));
                throw err;
              }
            }}
            onOpenTerminal={() => openView('terminal')}
            onReconfirm={reconfirm}
          />
        ) : (
          <Composer
            key="composer"
            placeholder={t('messageAgent', { name })}
            working={working}
            disabled={loadState === 'loading'}
            onSend={(text, attachments) => sendInput(text, false, attachments)}
            onUpload={api.upload}
            onInterrupt={async () => sendKey('Esc')}
            onReconfirm={reconfirm}
            initialText={draft ?? undefined}
            onInitialTextUsed={() => setDraft(null)}
            draftKey={paneId}
            insert={insert ?? undefined}
            onInserted={() => setInsert(null)}
          />
        ))}
      {changesOpen && (
        <ChangesSheet
          paneId={paneId}
          cwd={agent?.cwd ?? ''}
          onClose={() => setChangesOpen(false)}
          onQuote={(text) => {
            setChangesOpen(false);
            setInsert((prev) => ({ text, n: (prev?.n ?? 0) + 1 }));
          }}
        />
      )}
    </div>
  );
}
