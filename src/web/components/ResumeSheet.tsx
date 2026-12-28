import { t } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SessionItem } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { kindName, relativeTime } from '../agents-view';
import { AgentIcon } from './AgentIcon';
import { displayPath } from './DirPicker';

/** 恢复会话前确认一次：写明 agent、目录、最后一条消息和放在哪个工作区。 */
export function ResumeSheet(props: {
  item: SessionItem;
  workspaceLabel: string;
  home: string;
  /** 会话在远程机器上；本机省略。 */
  machine?: string | null;
  busy?: boolean;
  onConfirm(): Promise<void>;
  onOpenPane(paneId: string): void;
  onClose(): void;
}) {
  const { item } = props;
  const [last, setLast] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const working = Boolean(props.busy || localBusy);

  useEffect(() => () => { mounted.current = false; }, []);

  useEffect(() => {
    let active = true;
    setLast(null);
    api.sessionDetail(item.token, props.machine).then(
      (r) => { if (active) setLast(r.lastMessage); },
      () => { if (active) setLast(''); },
    );
    return () => { active = false; };
  }, [item.token]);

  async function confirm() {
    if (working) return;
    setLocalBusy(true);
    setError('');
    try {
      await props.onConfirm();
    } catch (err) {
      if (mounted.current) {
        setError(launchErrorText(err));
        setLocalBusy(false);
      }
    }
  }

  return (
    <>
      <div class="menu-backdrop" onClick={() => { if (!working) props.onClose(); }} />
      <div class="sheet resume-sheet" role="dialog" aria-label={t('resumeQuestion')}>
        <div class="grab" />
        <div class="ask-h">
          <AgentIcon kind={item.agent} />
          {t('resumeQuestion')}
        </div>
        <div class="kv">
          {kindName(item.agent)} · <b>{displayPath(item.cwd, props.home)}</b> · {relativeTime(item.lastActiveAt, Date.now())}
        </div>
        {last !== '' && (
          <div class="quote">
            <span class="k">{t('lastMessage')}</span>
            {last ?? '…'}
          </div>
        )}
        {item.maybeRunningPaneId && (
          <div class="warn-bar">
            {t('possiblyRunning')}
            <button type="button" class="link" disabled={working} onClick={() => props.onOpenPane(item.maybeRunningPaneId!)}>{t('openPane')}</button>
          </div>
        )}
        <div class="where">{t('resumeHint', { workspace: props.workspaceLabel })}</div>
        {error && <div class="launch-error">{error}</div>}
        <div class="sheet-actions">
          <button class="btn pri" disabled={working} onClick={() => void confirm()}>{working ? t('starting') : t('resumeAndOpen')}</button>
          <button class="btn sec" disabled={working} onClick={() => { if (!working) props.onClose(); }}>{t('cancel')}</button>
        </div>
      </div>
    </>
  );
}
