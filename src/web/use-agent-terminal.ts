import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatItem, ClientKey, DialogInput, QuestionAction, ScreenSnapshot } from '../shared/types';
import { codexInputVisible, codexModelMenu, slashCommand } from '../shared/slash-command';
import { t } from './locale';
import { api, ApiError, OfflineError } from './api';
import { screen } from './state';
import { useAgentChat, type AgentContext } from './use-agent-chat';

function matchingScreen(snap: ScreenSnapshot | null, paneId: string, viewport: boolean, dialogOnly = false) {
  // 从手动确认切回对话时，沿用已核对的追问，直到精简画面送达。
  if (dialogOnly && !viewport && snap?.paneId === paneId && snap.viewport && (snap.question || snap.questionShortcut)) return snap;
  return snap?.paneId === paneId && (!snap.dialogOnly || dialogOnly) && (snap.viewport === true) === viewport ? snap : null;
}

// 仅预览当前对话最后一条用户消息之后的追问。后续工具输出可能已经把题目挤出屏幕。
function questionPreview(items: ChatItem[]) {
  const last = items.findLast((item) => item.kind === 'user' || (item.kind === 'assistant' && item.followUp));
  if (last?.kind !== 'assistant' || last.excerpt || last.markdown.length > 8000) return;
  return last;
}

function questionId(snap: ScreenSnapshot | null) {
  return snap?.question?.id ?? snap?.questionShortcut;
}

export function useAgentTerminal(props: AgentContext) {
  const { paneId, agent } = props;
  const [command, setCommand] = useState<{ name: string; outcome: 'sent' | 'unknown' | 'needs-input'; model: boolean } | null>(null);
  const blocked = agent?.status === 'blocked';
  const [controls, setControls] = useState<'fallback' | 'requested' | null>(null);
  const manual = controls !== null && blocked;
  const setManualOpen = (open: boolean) => setControls(open ? 'requested' : null);
  const viewport = command !== null || manual;
  const chat = useAgentChat(props, viewport);
  const { page: { view, agentId }, request, showScreen, dispatch } = chat;
  const agentIdRef = useRef<string | null>(null);
  agentIdRef.current = agentId;
  const latestView = useRef({ view, command, manual });
  latestView.current = { view, command, manual };
  const modelMenuSeen = useRef<typeof command>(null);
  // 单发 "/" 只打开 agent 的指令菜单；没在菜单里确认（回车/Tab）就离开时，要把输入框里的 "/" 删掉
  const slashChosen = useRef(false);

  useEffect(() => () => {
    clearBareSlash(latestView.current.command);
    latestView.current.command = null;
  }, [paneId, props.live]);

  // 打开指令结果、终端或确认卡片时，先主动拉一次画面。
  async function refreshScreen(viewport: boolean, active: () => boolean) {
    const before = screen.peek();
    const dialogOnly = !showScreen && !viewport;
    const snap = await api.screen(paneId, viewport, dialogOnly);
    if (!active() || !matchingScreen(snap, paneId, viewport, dialogOnly)) return;
    const current = matchingScreen(screen.peek(), paneId, viewport, dialogOnly);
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

  // agent 弹出确认时让出位置给确认卡片；此时不发任何按键，免得落到确认框上
  useEffect(() => {
    if (blocked && command) setCommand(null);
  }, [blocked, command]);

  const scr = matchingScreen(screen.value, paneId, viewport, !showScreen);
  const codex = agent?.kind === 'codex' && agent.codexThread !== 'review' && view === 'chat' && !command;
  const shortcut = codex && blocked && controls !== 'requested' ? scr?.questionShortcut : undefined;
  const preview = codex && (scr?.question?.current === 0 || shortcut) && chat.page.load === 'ready' &&
    !chat.page.reason && !chat.store.tailDropped.value ? questionPreview(chat.store.items.value) : undefined;
  // 只剩状态栏时，历史题面只提供“展开”入口。选项和提交凭据仍须等真实题面出现。
  const question = codex ? scr?.question ?? (shortcut && preview
    ? { id: shortcut, current: 0, total: 0, title: '', options: [] } : undefined) : undefined;
  const dialog = blocked && !command && !question ? scr?.dialog ?? null : null;
  async function actOnQuestion(id: string, action: QuestionAction) {
    if (question?.id !== id || questionId(screen.peek()) !== id) throw new ApiError(409, 'dialog_changed');
    const expected = target();
    try {
      await api.question(paneId, id, action, expected);
    } finally {
      const active = () => agentIdRef.current === expected && latestView.current.view === 'chat' &&
        !latestView.current.command && !latestView.current.manual && questionId(screen.peek()) === id;
      if (active()) await refreshScreen(false, active).catch(() => undefined);
    }
  }
  useEffect(() => {
    if (!blocked || view !== 'chat' || question) setControls(null);
    else if (dialog) setControls((current) =>
      current === 'requested' ? current : dialog.options.length === 0 ? 'fallback' : null);
  }, [blocked, view, dialog, question]);
  useEffect(() => {
    if (chat.page.sideId && (command?.name === '/side' || command?.name === '/btw')) setCommand(null);
  }, [chat.page.sideId, command]);

  async function refreshPrompt() {
    const id = agentId;
    await refreshScreen(true, () => agentIdRef.current === id && latestView.current.manual && latestView.current.view === 'chat');
  }

  async function sendPromptInput(input: DialogInput, frameId: string) {
    if (!manual || !frameId || scr?.frameId !== frameId) throw new ApiError(409, 'dialog_changed');
    try {
      await api.dialogInput(paneId, input, target(), frameId);
    } finally {
      await refreshPrompt().catch(() => undefined);
    }
  }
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
    setManualOpen(false);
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

  function reconfirm() {
    setCommand(null);
    chat.reload();
  }

  return { chat, scr, dialog, question, preview, actOnQuestion, command, commandNotice, modelMenu, target, openView,
    sendInput, sendKey, sendMenuKey, closeCommand, reconfirm, manual, setManualOpen, sendPromptInput, refreshPrompt };
}
