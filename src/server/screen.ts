import type { Dialog, ScreenSnapshot } from '../shared/types.js';
import { DEFAULT_TITLE, parseDialog } from './dialog.js';
import type { HerdrClient } from './herdr/client.js';
import type { PaneReadResult, RawAgent } from './herdr/types.js';

export async function readVisible(herdr: HerdrClient, paneId: string): Promise<string> {
  const result = await herdr.request<PaneReadResult>('pane.read', { pane_id: paneId, source: 'visible', format: 'text' });
  return result.read.text;
}

/** 终端视图画面（保留 ANSI，按逻辑行不折行）；agent 处于 blocked 时附带确认框解析结果。 */
export async function readScreen(herdr: HerdrClient, raw: RawAgent): Promise<ScreenSnapshot> {
  const r = await herdr.request<PaneReadResult>('pane.read', {
    pane_id: raw.pane_id,
    source: 'recent_unwrapped',
    format: 'ansi',
    strip_ansi: false,
    lines: 400,
  });
  let dialog = null;
  if (raw.agent_status === 'blocked') {
    const visible = await readVisible(herdr, raw.pane_id);
    dialog = parseDialog(visible) ?? fallbackDialog(visible);
  }
  return { paneId: raw.pane_id, text: r.read.text, revision: r.read.revision, dialog };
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

/** 当前画面上的确认框（认不出时为 null）。 */
export async function currentDialog(herdr: HerdrClient, paneId: string): Promise<Dialog | null> {
  return parseDialog(await readVisible(herdr, paneId));
}
