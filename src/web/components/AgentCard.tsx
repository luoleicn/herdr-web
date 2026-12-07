import type { AgentSummary } from '../../shared/types';
import { relativeTime, statusLabel } from '../agents-view';
import { t } from '../locale';
import { agentHash, navigate } from '../router';
import { AgentIcon } from './AgentIcon';

export function AgentCard(props: { agent: AgentSummary; now: number }) {
  const a = props.agent;
  const cls = ['item', a.status === 'blocked' ? 'blocked' : '', a.unseen ? 'unseen' : ''].filter(Boolean).join(' ');
  return (
    <div class={cls} role="button" tabIndex={0} onClick={() => navigate(agentHash(a.paneId))}>
      <AgentIcon kind={a.kind} status={a.status} />
      <div class="mid">
        <div class="tr">
          <div class="t">{a.title}</div>
          <span class="time">{relativeTime(a.lastActivityAt, props.now)}</span>
        </div>
        <div class="p">
          {/* 完成后还没打开看过：排在运行中前面，标出来才知道为什么 */}
          {a.unseen && <span class="unread-tag">{t('unread')}</span>}
          <span class={`st ${a.status}`}>{statusLabel(a.status)}</span>
          {a.preview ? ` · ${a.preview}` : ''}
        </div>
      </div>
    </div>
  );
}
