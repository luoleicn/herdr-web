import { t, terminalReasonText } from '../locale';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isLaunchKind, type AgentSummary, type Dialog, type PromptIndexItem } from '../../shared/types';
import { agentTargetError, api, ApiError, isStaleAgentError, OfflineError } from '../api';
import { useChatPress } from '../use-chat-press';
import { ChatActions } from '../components/ChatActions';
import type { AgentContext } from '../use-agent-chat';
import { useAgentTerminal } from '../use-agent-terminal';
import { useApproval } from '../use-approval';
import { activity, pendingInputs, snapshot, suggestion } from '../state';
import { kindName } from '../agents-view';
import { AgentStatusLabel, DiffCount, MachineLabel } from '../components/ActivityLabels';
import { linearSkin } from '../theme';
import { navigate } from '../router';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { ChatView } from '../components/ChatView';
import { Composer } from '../components/Composer';
import { PendingInputBar } from '../components/PendingInputBar';
import { ChangesSheet } from '../components/ChangesSheet';
import { SideChat } from '../components/SideChat';
import { PromptIndexSheet } from '../components/PromptIndexSheet';
import { editCounts } from '../changes';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { PromptControls } from '../components/PromptControls';
import { CodexThreadLabel } from '../components/CodexThreadLabel';
import { CodexQuestions } from '../components/CodexQuestions';
import { TerminalView } from '../components/TerminalView';
import { WorkingBubble } from '../components/WorkingBubble';
import { takeHandoff } from '../launch-handoff';
import { machineOf } from '../../shared/machines';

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
  const [sideOpen, setSideOpen] = useState(false);
  const [indexOpen, setIndexOpen] = useState(false);
  const [activePromptId, setActivePromptId] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ id: string; seq: number } | null>(null);
  const [jumping, setJumping] = useState(false);
  const activePromptGetter = useRef<(() => string | null) | null>(null);
  const registerActivePrompt = useCallback((getter: (() => string | null) | null) => {
    activePromptGetter.current = getter;
  }, []);
  const [sendingAction, setSendingAction] = useState(false);
  const [switching, setSwitching] = useState<'side' | 'main' | null>(null);
  const [switchError, setSwitchError] = useState('');
  const [hasAttachments, setHasAttachments] = useState(false);
  const [sentFor, setSentFor] = useState<string | null>(null);
  const [insert, setInsert] = useState<{ text: string; n: number } | null>(null);
  const { paneId, agent } = props;
  const machine = machineOf(paneId);
  const terminal = useAgentTerminal(props);
  const { chat, scr, dialog, command, commandNotice, modelMenu, target, openView, sendInput, sendKey, sendMenuKey, closeCommand } = terminal;
  const { page: { view, reason, load: loadState }, live, store, reload, loadOlder, jumpTo } = chat;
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
  const review = reason === 'codexReview' || agent?.codexThread === 'review';
  const thread = review ? 'review' : chat.page.sideId ? 'side' : undefined;
  const draftKey = chat.page.sideId ? `${paneId}:side:${chat.page.sideId}` : paneId;
  const question = review ? undefined : terminal.question;
  const needsInput = agent?.status === 'blocked' && !question;
  const newCommand = kind === 'codex' ? '/new' : '/clear';
  // AGY 可能在新对话的第一轮才会上报 ID。保留实时订阅，暂时收起旧记录。
  const awaitingChat = Boolean(sentFor && id === sentFor && !reason);
  useEffect(() => {
    if (sentFor && id && (id !== sentFor || reason)) setSentFor(null);
  }, [sentFor, id, reason]);
  const ready = !awaitingChat && (agent?.status === 'idle' || agent?.status === 'done');
  const side = thread === 'side';
  // Claude 的侧边对话在主对话旁边打开，不用离开主对话，也就没有这些限制
  const switchHint = kind === 'claude' ? undefined : hasAttachments ? t('sideAttachments') : reason === 'noConversation' ? t('sideNeedsChat')
    : reason || awaitingChat || (!working && !ready) ? t('sideUnverified') : undefined;
  // 菜单、模型入口和长按共用同一范围，遇到审批或切换会话时一起收起。
  const press = useChatPress(view === 'chat' && loadState === 'ready' && isLaunchKind(kind)
    && !review && !question?.current && !needsInput && !changesOpen && !sideOpen && !indexOpen
    && !command && !dialog && !sendingAction && !switching ? id : null);
  const canOpenModel = press.enabled && !side;
  const canOpenIndex = !reason && !review && !awaitingChat && loadState === 'ready';

  useEffect(() => {
    setSideOpen(false);
    setIndexOpen(false);
    setJumpTarget(null);
    setJumping(false);
  }, [paneId, chat.page.sideId]);

  useEffect(() => {
    if (loadState === 'loading') setJumpTarget(null);
  }, [loadState]);

  function openPromptIndex() {
    press.close();
    setActivePromptId(activePromptGetter.current?.() ?? null);
    setIndexOpen(true);
  }

  async function selectPrompt(item: PromptIndexItem, transcriptId: string) {
    setIndexOpen(false);
    if (view !== 'chat') openView('chat');
    setJumping(true);
    try {
      const outcome = await jumpTo({ id: item.id, offset: item.offset, transcriptId });
      if (outcome === 'local' || outcome === 'loaded') {
        setJumpTarget((prev) => ({ id: item.id, seq: (prev?.seq ?? 0) + 1 }));
      }
    } catch {
      setNotice(t('jumpFailed'));
    } finally {
      setJumping(false);
    }
  }

  async function send(text: string, attachments?: string[]) {
    const question = kind === 'claude' && !attachments?.length ? /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim()) : null;
    if (question) {
      if (question[1]) await api.askSide(paneId, question[1], target());
      setSideOpen(true);
    } else {
      await sendInput(text, false, attachments);
    }
    reset();
  }

  async function switchChat() {
    if (kind === 'claude') {
      press.close();
      setSideOpen(true);
      return;
    }
    if (kind !== 'codex' || !id || switchHint || switching || sendingAction) return;
    const next = side ? 'main' : 'side';
    press.close();
    setSwitchError('');
    setSwitching(next);
    try {
      await api.switchCodexChat(paneId, next, id);
      reset();
      reload();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      const unknown = err instanceof OfflineError || code === 'side_switch_unknown' || code === 'agent_outcome_unknown';
      if (isStaleAgentError(err) || unknown) reload();
      setSwitchError(unknown ? t('sideSwitchUnknown')
        : code === 'side_needs_chat' ? t('sideNeedsChat')
        : code === 'side_return_unavailable' ? t('sideReturnUnavailable')
        : code === 'side_input_unavailable' ? t('sideInputUnavailable')
        : code === 'agent_not_ready' ? t('agentNotReady')
        : agentTargetError(err) ?? t('actionFailed'));
    } finally {
      setSwitching(null);
    }
  }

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
  const nextLine = suggestion.value?.paneId === paneId ? suggestion.value.text ?? undefined : undefined;
  const currentPendingMsg = pendingInputs.value;
  const currentTranscriptId = store.end.value !== null ? store.cursor()?.transcriptId ?? null : null;
  const currentPending = currentPendingMsg?.paneId === paneId
    && (!currentPendingMsg.transcriptId || !currentTranscriptId || currentPendingMsg.transcriptId === currentTranscriptId)
    ? currentPendingMsg.pending
    : null;
  // 「改动」入口一直在。这一轮用编辑工具改过文件时带上行数；这一轮的开头还没加载，或 Antigravity 的记录里没有改动内容时，不知道有没有改
  const counts = kind === 'agy' ? null : editCounts(store.items.value, store.before.value, store.trimmed.value, store.tailDropped.value);
  const showChanges = isLaunchKind(kind) && !reason && !review && !awaitingChat && loadState === 'ready';
  const edited = showChanges && counts?.files ? counts : null;
  const linear = linearSkin.value;
  const footer = useMemo(() => {
    if (working) return <WorkingBubble activity={details} />;
    if (!edited) return null;
    return (
      <button type="button" class="changes-card" onClick={() => setChangesOpen(true)}>
        {linear && <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" aria-hidden="true">
          <rect x="5" y="2" width="14" height="20" rx="3" /><path d="M9 8h6M12 5v6m-3 5h6" />
        </svg>}
        <span>{t(edited.files === 1 ? 'changesEntryOne' : 'changesEntry', { files: edited.files })}</span>
        {!linear && <span class="n mono"><DiffCount added={edited.added} removed={edited.removed} /></span>}
        <span class="go">{t('changesView')}</span>
      </button>
    );
  }, [working, details, edited?.files, edited?.added, edited?.removed, linear]);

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
          <div class="p detail-subtitle">
            {thread && <CodexThreadLabel mode={thread} />}
            <span class="detail-location">
              {canOpenModel ? (
                <button type="button" class="model-trigger" aria-label={t('modelTitle', { name })}
                  aria-haspopup="dialog" aria-expanded={press.origin?.source === 'model'}
                  onClick={(e) => press.open('model', e.currentTarget)}>
                  {name}
                  <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m4 6 4 4 4-4" />
                  </svg>
                </button>
              ) : <span class="detail-agent">{agent ? name : t('agentGone')}</span>}
              {agent?.cwdName && <span class="detail-cwd">{` · ${agent.cwdName}`}</span>}
            </span>
            <MachineLabel machine={machine} />
          </div>
        </div>
        {agent && <AgentStatusLabel variant="pill" agent={agent} />}
        {press.enabled && (
          <button type="button" class="chat-more" aria-label={t('chatActions')} aria-haspopup="dialog"
            aria-expanded={press.origin?.source === 'header'} onClick={(e) => press.open('header', e.currentTarget)}>
            <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
            </svg>
          </button>
        )}
      </div>
      {switching && <div class="switch-info" role="status">{t(switching === 'side' ? 'sideOpening' : 'sideReturning')}</div>}
      {jumping && !switching && <div class="switch-info" role="status">{t('jumpingPrompt')}</div>}
      {switchError && (
        <div class="launch-notice switch-error" role="alert">
          <span>{switchError}</span>
          <button type="button" aria-label={t('closeNotice')} onClick={() => setSwitchError('')}>×</button>
        </div>
      )}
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
      {!review && (
        <div class="seg-row">
          <div class="seg">
            <button class={view === 'chat' ? 'on' : ''} aria-pressed={view === 'chat'} onClick={() => openView('chat')}>
              {t('chat')}
            </button>
            <button class={view === 'terminal' ? 'on' : ''} aria-pressed={view === 'terminal'} onClick={() => openView('terminal')}>
              {t('terminal')}
            </button>
          </div>
          {view === 'chat' && showChanges && (
            <button
              type="button"
              class="index-btn changes-entry"
              aria-label={edited ? `${t('changesEntry', { files: edited.files })} +${edited.added} −${edited.removed}` : t('changesEntryUnknown')}
              aria-haspopup="dialog"
              onClick={() => setChangesOpen(true)}
            >
              <span class={edited ? 'word' : undefined}>{t('changesShort')}</span>
              {edited && <span class="mono"><span class="add">{`+${edited.added}`}</span><span class="del">{`−${edited.removed}`}</span></span>}
            </button>
          )}
          {canOpenIndex && (
            <button
              type="button"
              class={indexOpen ? 'index-btn on' : 'index-btn'}
              aria-label={t('promptIndex')}
              aria-haspopup="dialog"
              aria-expanded={indexOpen}
              onClick={openPromptIndex}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
              </svg>
              <span>{t('promptIndexShort')}</span>
            </button>
          )}
        </div>
      )}
      {review ? (
        <div class="review-status" role="status">
          {!needsInput && <>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">
              <path d="M12 2 4 5v6c0 5 3 8.5 8 11 5-2.5 8-6 8-11V5L12 2ZM8.5 12l2.5 2.5 5-5" />
            </svg>
            <h2>{t('codexReview')}</h2>
            <p>{t('autoReviewBody')}</p>
          </>}
        </div>
      ) : view === 'chat' ? (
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
            pinnedQuestion={terminal.preview?.id}
            needsInput={needsInput}
            before={store.before.value}
            settled={ready}
            startTimesOnly={kind === 'agy'}
            trimmed={store.trimmed.value}
            transcriptLimited={store.transcriptLimited.value}
            newer={store.newer.value}
            tailDropped={store.tailDropped.value}
            jumpTarget={jumpTarget}
            onRegisterActivePrompt={registerActivePrompt}
            onReload={reload}
            onAtBottom={() => store.followLive()}
            footer={linear && dialog ? null : footer}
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
      {(view === 'chat' || review) &&
        (terminal.manual && !question ? (
          <PromptControls key={id ?? 'unverified'} snapshot={scr} verified={!!id}
            onInput={terminal.sendPromptInput} onRefresh={terminal.refreshPrompt}
            onReconfirm={reconfirm} onChoices={() => terminal.setManualOpen(false)} />
        ) : command && !review ? (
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
            agentId={id}
            machine={machine || snapshot.value?.displayName || t('thisComputer')}
            cwd={agent?.cwd}
            {...actions}
            reviewOnly={review}
            onManual={() => terminal.setManualOpen(true)}
            onAnswerUnverified={() => {
              setNotice(t('answerUnverified'));
              terminal.setManualOpen(true);
            }}
            onReconfirm={reconfirm}
          />
        ) : needsInput ? (
          <button type="button" class="sheet prompt-wait" onClick={reconfirm}>{t('manualPending')} · {t('manualRefresh')}</button>
        ) : review ? null : (
          <>
            {question && <CodexQuestions key={question.id} question={question} verified={!!id}
              preview={terminal.preview?.markdown} onManual={() => terminal.setManualOpen(true)}
              onAction={terminal.actOnQuestion} onRefresh={reconfirm} />}
            <div class="composer-slot" hidden={!!question?.current}>
              <PendingInputBar pending={currentPending} />
              <Composer
                key={draftKey}
                placeholder={thread === 'side' ? t('sideMessage') : t('messageAgent', { name })}
                suggestion={nextLine}
                sideAction={linear && press.enabled && (kind === 'claude' || kind === 'codex') ? {
                  label: t(side ? 'backToMain' : 'sideChat'), hint: switchHint, run: switchChat,
                } : undefined}
                working={working}
                disabled={loadState === 'loading' || sendingAction || !!switching || !!question?.current}
                onSend={send}
                onUpload={(blob, opts) => api.upload(blob, { ...opts, machine })}
                onAttachmentsChange={setHasAttachments}
                onInterrupt={async () => void (await (kind === 'claude' ? api.interrupt(paneId, target()) : sendKey('Esc')))}
                onReconfirm={reconfirm}
                initialText={draft ?? undefined}
                onInitialTextUsed={() => setDraft(null)}
                draftKey={draftKey}
                insert={insert ?? undefined}
                onInserted={() => setInsert(null)}
              />
            </div>
          </>
        ))}
      {press.origin && id && isLaunchKind(kind) && (
        <ChatActions origin={press.origin} paneId={paneId} kind={kind} agentId={id} ready={ready}
          side={side} switchHint={switchHint} onSwitch={() => void switchChat()}
          onClose={press.close} onNewChat={() => void quickCommand(newCommand)}
          onNative={(text) => void quickCommand(text)}
          onReconfirm={() => { press.close(); reconfirm(); }} />
      )}
      {changesOpen && (
        <ChangesSheet
          paneId={paneId}
          cwd={agent?.cwd ?? ''}
          initial={counts?.files === 0 ? 'uncommitted' : 'turn'}
          onClose={() => setChangesOpen(false)}
          onQuote={(text) => {
            setChangesOpen(false);
            setInsert((prev) => ({ text, n: (prev?.n ?? 0) + 1 }));
          }}
        />
      )}
      {sideOpen && id && (
        <SideChat key={id} paneId={paneId} agentId={id} status={agent?.status}
          onClose={() => setSideOpen(false)}
          onReconfirm={() => { setSideOpen(false); reconfirm(); }} />
      )}
      {indexOpen && (
        <PromptIndexSheet
          paneId={paneId}
          activePromptId={activePromptId}
          onClose={() => setIndexOpen(false)}
          onSelect={(item, transcriptId) => void selectPrompt(item, transcriptId)}
        />
      )}
    </div>
  );
}
