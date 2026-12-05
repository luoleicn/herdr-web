import type { ScreenSnapshot } from '../shared/types.js';
import { parseDialog } from './dialog.js';
import type { HerdrClient } from './herdr/client.js';
import type { PaneReadResult, RawAgent } from './herdr/types.js';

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
    const v = await herdr.request<PaneReadResult>('pane.read', { pane_id: raw.pane_id, source: 'visible', format: 'text' });
    dialog = parseDialog(v.read.text);
  }
  return { paneId: raw.pane_id, text: r.read.text, revision: r.read.revision, dialog };
}
