import type { Dialog, ScreenSnapshot } from '../shared/types.js';
import { DEFAULT_TITLE, dialogId, readDialog } from './dialog.js';
import { opaqueIdentity } from './identity.js';
import { questionShortcutId, readCodexQuestion } from './agents/codex-question.js';
import type { HerdrClient } from './herdr/client.js';
import type { PaneReadResult, RawAgent } from './herdr/types.js';

export async function readVisibleResult(herdr: HerdrClient, paneId: string): Promise<{ text: string; truncated: boolean; revision: number }> {
  const result = await herdr.request<PaneReadResult>('pane.read', { pane_id: paneId, source: 'visible', format: 'text' });
  return { text: result.read.text, revision: result.read.revision, truncated: result.read.truncated === true };
}

export async function readVisible(herdr: HerdrClient, paneId: string): Promise<string> {
  return (await readVisibleResult(herdr, paneId)).text;
}

function visibleDialog(text: string): Dialog {
  const parsed = readDialog(text);
  return parsed ? { ...parsed.dialog, id: dialogId(parsed) } : fallbackDialog(text);
}

export async function readDialogScreen(
  herdr: HerdrClient, raw: RawAgent,
  visible = () => readVisibleResult(herdr, raw.pane_id),
  side = false,
): Promise<ScreenSnapshot> {
  const blocked = raw.agent_status === 'blocked';
  const frame = blocked || raw.agent === 'codex' ? await visible() : null;
  const question = frame && !frame.truncated && raw.agent === 'codex' ? readCodexQuestion(frame.text, side) : null;
  const dialog = blocked && frame && !question ? visibleDialog(frame.text) : null;
  const questionShortcut = dialog && !dialog.options.length && frame && !frame.truncated && raw.agent === 'codex'
    ? questionShortcutId(frame.text, side) : undefined;
  return {
    paneId: raw.pane_id, revision: frame?.revision ?? raw.revision, text: '', dialogOnly: true, dialog,
    ...(questionShortcut ? { questionShortcut } : {}),
    ...(question ? { question } : {}),
  };
}

export function dialogFrameId(paneId: string, visibleAnsi: string): string {
  return opaqueIdentity('dialog-frame', [paneId, visibleAnsi]);
}

export async function readPromptFrame(herdr: HerdrClient, paneId: string) {
  const { read } = await herdr.request<PaneReadResult>('pane.read', {
    pane_id: paneId, source: 'visible', format: 'ansi', strip_ansi: false,
  });
  return read;
}

/** 交互菜单保留当前屏幕布局，普通终端视图显示最近的输出。 */
export async function readScreen(
  herdr: HerdrClient, raw: RawAgent, viewport = false,
  visible = () => readVisibleResult(herdr, raw.pane_id),
  side = false,
): Promise<ScreenSnapshot> {
  const read = viewport ? await readPromptFrame(herdr, raw.pane_id) : (await herdr.request<PaneReadResult>('pane.read', {
    pane_id: raw.pane_id,
    source: 'recent_unwrapped', lines: 400,
    format: 'ansi',
    strip_ansi: false,
  })).read;
  // 首次读取可能恰逢 Codex 重绘。手动面板也要继续识别追问，不再给它签发通用按键凭据。
  const { dialog, question, questionShortcut } = raw.agent_status === 'blocked'
    ? await readDialogScreen(herdr, raw, visible, side) : { dialog: null };
  return { paneId: raw.pane_id, text: read.text, revision: read.revision, dialog, ...(question ? { question } : {}),
    ...(questionShortcut ? { questionShortcut } : {}),
    ...(viewport ? { viewport: true } : {}),
    ...(viewport && dialog && read.text.trim() ? { frameId: dialogFrameId(raw.pane_id, read.text) } : {}) };
}

/** 认不出确认框时先显示最后几行，手机再按需打开当前画面的操作卡。 */
export function fallbackDialog(visible: string): Dialog {
  const lines = visible
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-8);
  return { title: DEFAULT_TITLE, detail: lines.join('\n'), options: [] };
}
