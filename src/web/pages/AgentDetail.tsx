import { t, terminalReasonText } from '../locale';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { isLaunchKind, type AgentSummary, type Dialog } from '../../shared/types';
import { agentTargetError, api, ApiError, isStaleAgentError } from '../api';
import { useChatPress } from '../use-chat-press';
import { ChatActions } from '../components/ChatActions';
import type { AgentContext } from '../use-agent-chat';
import { useAgentTerminal } from '../use-agent-terminal';
import { useApproval } from '../use-approval';
import { activity, pendingInputs, snapshot } from '../state';
import { kindName, statusLabel, turnDuration, turnLine } from '../agents-view';
import { navigate } from '../router';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { PendingInputBar } from '../components/PendingInputBar';
import { ChangesSheet } from '../components/ChangesSheet';
import { editCounts } from '../changes';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { TerminalView } from '../components/TerminalView';
import { WorkingBubble } from '../components/WorkingBubble';
import { takeHandoff } from '../launch-handoff';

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

/** 多选题切换勾选不重挂确认卡片，避免清掉已输入的补充文字。 */
function dialogKey(d: Dialog): string {
  if (!d.multiSelect) return d.id ?? JSON.stringify(d);
  return JSON.stringify([d.title, d.detail, true, d.options.map((o) => [o.key, o.label, o.role])]);
}

export function AgentDetail(props: AgentContext) {
  // 刚从「新建 agent」过来：顶部提示一次，没发出去的第一条消息放进输入框
  const [handoff] = useState(() => takeHandoff(props.paneId));
  const [notice, setNotice] = useState(handoff?.notice ?? null);
  // 草稿只用一次：输入框会随审批框、命令面板卸载再挂载，不能让已经发过的草稿再出现
  const [draft, setDraft] = useState(handoff?.draft ?? null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [sendingAction, setSendingAction] = useState(false);
  const [sentFor, setSentFor] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ text: string; n: number } | null>(null);
  const { paneId, agent } = props;
  const terminal = useAgentTerminal(props);
  const { chat, scr, dialog, command, commandNotice, modelMenu, target, openView, sendInput, sendKey, sendMenuKey, closeCommand } = terminal;
  const { page: { view, reason, load: loadState }, live, store, reload, loadOlder } = chat;
  const { followupError, followupStale, actions, reset } = useApproval(paneId, dialog, target);

  function reconfirm() {
    reset();
    terminal.reconfirm();
  }

  const herdrState = snapshot.value?.herdr ?? null;
  const showBanner = live === 'paused' || live === 'offline' || (herdrState !== null && herdrState !== 'ok');

  const kind = agent?.kind ?? '';
  const name = kindName(kind || 'agent');
  const working = agent?.status === 'working';
  const id = chat.page.agentId;
  const newCommand = kind === 'codex' ? '/new' : '/clear';
  // AGY 可能在新对话的第一轮才会上报 ID。保留实时订阅，暂时收起旧记录。
  const awaitingChat = Boolean(sentFor && id === sentFor && !reason);
  useEffect(() => {
    if (sentFor && id && (id !== sentFor || reason)) setSentFor(null);
  }, [sentFor, id, reason]);
  const ready = !awaitingChat && (agent?.status === 'idle' || agent?.status === 'done');
  const press = useChatPress(view === 'chat' && loadState === 'ready' && isLaunchKind(kind)
    && !changesOpen && !command && !dialog && !sendingAction ? id : null);

  async function quickCommand(text: string) {
    if (!ready || !id || sendingAction) return;
    press.close();
    setSendingAction(true);
    try {
      if (text === newCommand) {
        // 不经过输入框，也不打开指令面板。保留草稿和附件，等会话上报后再显示新记录。
        await api.prompt(paneId, text, id);
        setSentFor(id);
        reload();
      } else {
        await sendInput(text);
      }
      reset();
    } catch (err) {
      if (isStaleAgentError(err)) reload();
      setNotice(agentTargetError(err) ?? t(err instanceof ApiError && err.status === 409 ? 'agentNotReady' : 'sendFailed'));
    } finally {
      setSendingAction(false);
    }
  }
  const currentActivity = activity.value;
  const details = currentActivity?.paneId === paneId ? currentActivity.activity : null;
  const currentPendingMsg = pendingInputs.value;
  const currentTranscriptId = store.end.value !== null ? store.cursor()?.transcriptId ?? null : null;
  const currentPending = currentPendingMsg?.paneId === paneId
    && (!currentPendingMsg.transcriptId || !currentTranscriptId || currentPendingMsg.transcriptId === currentTranscriptId)
    ? currentPendingMsg.pending
    : null;
  // 「改动」入口：这一轮用编辑工具改过文件，或这一轮的开头还没加载、不知道有没有改
  const counts = editCounts(store.items.value, store.before.value, store.trimmed.value, store.tailDropped.value);
  const canShowChanges = (agent?.kind === 'claude' || agent?.kind === 'codex') && !reason && !awaitingChat && loadState === 'ready';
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
    <div class="detail" {...press.handlers}>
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
        {agent && (
          <span class={`pill ${agent.recentlyDone ? 'done' : agent.status}`}>
            {agent.recentlyDone ? t('recentlyDone') : statusLabel(agent.status)}
          </span>
        )}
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
          <button type="button" class="reconfirm-btn" aria-label={t('closeNotice')} onClick={reset}>×</button>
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
        awaitingChat ? (
          <div class="msgs">
            <div class="div" role="status">{t('newChatSent', { command: newCommand })}</div>
            <button type="button" class="link" onClick={() => { setSentFor(null); reload(); }}>{t('checkChat')}</button>
          </div>
        ) : reason ? (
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
            onLoadOlder={loadOlder}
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
          onText={async (text) => { await sendInput(text, true); reset(); }}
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
            key={dialogKey(dialog)}
            dialog={dialog}
            agentKind={kind}
            {...actions}
            onOpenTerminal={() => openView('terminal')}
            onAnswerUnverified={() => {
              setNotice(t('answerUnverified'));
              openView('terminal');
            }}
            onReconfirm={reconfirm}
          />
        ) : (
          <>
            <PendingInputBar pending={currentPending} />
            <Composer
              key="composer"
              placeholder={t('messageAgent', { name })}
              working={working}
              disabled={loadState === 'loading' || sendingAction}
              onSend={async (text, attachments) => { await sendInput(text, false, attachments); reset(); }}
              onUpload={api.upload}
              onInterrupt={async () => sendKey('Esc')}
              onReconfirm={reconfirm}
              initialText={draft ?? undefined}
              onInitialTextUsed={() => setDraft(null)}
              draftKey={paneId}
              insert={insert ?? undefined}
              onInserted={() => setInsert(null)}
            />
          </>
        ))}
      {press.point && id && isLaunchKind(kind) && (
        <ChatActions point={press.point} paneId={paneId} kind={kind} agentId={id} ready={ready}
          onClose={press.close} onNewChat={() => void quickCommand(newCommand)}
          onNative={(text) => void quickCommand(text)}
          onReconfirm={() => { press.close(); reconfirm(); }} />
      )}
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
