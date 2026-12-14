import type { Dialog, ScreenSnapshot } from '../shared/types.js';
import { DEFAULT_TITLE, dialogId, readDialog } from './dialog.js';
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
): Promise<ScreenSnapshot> {
  const frame = raw.agent_status === 'blocked' ? await visible() : null;
  return {
    paneId: raw.pane_id, revision: frame?.revision ?? raw.revision, text: '', dialogOnly: true,
    dialog: frame ? visibleDialog(frame.text) : null,
  };
}

/** 交互菜单保留当前屏幕布局，普通终端视图显示最近的输出。 */
export async function readScreen(
  herdr: HerdrClient, raw: RawAgent, viewport = false,
  visible = () => readVisibleResult(herdr, raw.pane_id),
): Promise<ScreenSnapshot> {
  const r = await herdr.request<PaneReadResult>('pane.read', {
    pane_id: raw.pane_id,
    ...(viewport ? { source: 'visible' } : { source: 'recent_unwrapped', lines: 400 }),
    format: 'ansi',
    strip_ansi: false,
  });
  let dialog = null;
  if (raw.agent_status === 'blocked') {
    dialog = visibleDialog((await visible()).text);
  }
  return { paneId: raw.pane_id, text: r.read.text, revision: r.read.revision, dialog, ...(viewport ? { viewport: true } : {}) };
}

/** 认不出确认框时的兜底卡片：显示画面最后几行，引导去终端视图处理。 */
export function fallbackDialog(visible: string): Dialog {
  const lines = visible
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-8);
  return { title: DEFAULT_TITLE, detail: lines.join('\n'), options: [] };
}
