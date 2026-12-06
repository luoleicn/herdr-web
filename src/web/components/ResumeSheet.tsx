import { useEffect, useState } from 'preact/hooks';
import type { SessionItem } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { kindName, relativeTimeZh } from '../agents-view';
import { AgentIcon } from './AgentIcon';
import { displayPath } from './DirPicker';

/** 恢复会话前确认一次：写明 agent、目录、最后一条消息和放在哪个工作区。 */
export function ResumeSheet(props: {
  item: SessionItem;
  workspaceLabel: string;
  home: string;
  onConfirm(): Promise<void>;
  onOpenPane(paneId: string): void;
  onClose(): void;
}) {
  const { item } = props;
  const [last, setLast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.sessionDetail(item.token).then((r) => setLast(r.lastMessage), () => setLast(''));
  }, [item.token]);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await props.onConfirm();
    } catch (err) {
      setError(launchErrorText(err));
      setBusy(false);
    }
  }

  return (
    <>
      <div class="menu-backdrop" onClick={props.onClose} />
      <div class="sheet resume-sheet" role="dialog" aria-label="恢复这个会话？">
        <div class="grab" />
        <div class="ask-h">
          <AgentIcon kind={item.agent} />
          恢复这个会话？
        </div>
        <div class="kv">
          {kindName(item.agent)} · <b>{displayPath(item.cwd, props.home)}</b> · {relativeTimeZh(item.lastActiveAt, Date.now())}
        </div>
        {last !== '' && (
          <div class="quote">
            <span class="k">最后一条：</span>
            {last ?? '…'}
          </div>
        )}
        {item.maybeRunningPaneId && (
          <div class="warn-bar">
            ⚠ 这个目录里有一个无法确认会话的窗格，可能就是它
            <button type="button" class="link" onClick={() => props.onOpenPane(item.maybeRunningPaneId!)}>打开那个窗格</button>
          </div>
        )}
        <div class="where">▸ 在「{props.workspaceLabel}」工作区新开标签页，不抢电脑上的焦点</div>
        {error && <div class="launch-error">{error}</div>}
        <div class="sheet-actions">
          <button class="btn pri" disabled={busy} onClick={() => void confirm()}>{busy ? '正在启动…' : '恢复并打开'}</button>
          <button class="btn sec" onClick={props.onClose}>取消</button>
        </div>
      </div>
    </>
  );
}
