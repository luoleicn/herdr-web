import type { AgentSummary } from '../../shared/types';
import { relativeTimeZh, statusLabel } from '../agents-view';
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
          <span class="time">{relativeTimeZh(a.lastActivityAt, props.now)}</span>
        </div>
        <div class="p">
          <span class={`st ${a.status}`}>{statusLabel(a.status)}</span>
          {a.preview ? ` · ${a.preview}` : ''}
        </div>
      </div>
    </div>
  );
}
