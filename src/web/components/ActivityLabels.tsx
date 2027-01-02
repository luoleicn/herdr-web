import type { AgentStatus, AgentSummary } from '../../shared/types';
import { statusLabel } from '../agents-view';
import { t } from '../locale';
import { linearSkin } from '../theme';

export function StatusMark({ state }: { state: AgentStatus | 'error' }) {
  return (
    <svg class="status-mark" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9.4" stroke-dasharray={state === 'idle' ? '3.4 3.2' : undefined} />
      {state === 'working' && <path d="M12 5.5a6.5 6.5 0 0 1 0 13Z" fill="currentColor" stroke="none" />}
      {state === 'blocked' && <path d="M12 7.5V13m0 3.5v.1" stroke-width="2.6" />}
      {state === 'done' && <path d="m7.7 12.2 2.8 2.9 5.9-6.2" />}
      {state === 'error' && <path d="m9 9 6 6m0-6-6 6" />}
      {state === 'unknown' && <path d="M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 1.6m0 3v.1" />}
    </svg>
  );
}

export function AgentStatusLabel({ agent, variant }: { agent: AgentSummary; variant: 'st' | 'pill' }) {
  const state = agent.recentlyDone ? 'done' : agent.status;
  return (
    <span class={`${variant} ${state}`}>
      {linearSkin.value && <StatusMark state={state} />}
      {agent.recentlyDone ? t('recentlyDone') : statusLabel(agent.status)}
    </span>
  );
}

export function MachineLabel({ machine, local }: { machine?: string | null; local?: boolean }) {
  const linear = linearSkin.value;
  if (!machine && !(local && linear)) return null;
  return (
    <span class="ws-machine">
      {linear && (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
          {machine ? <>
            <rect x="2.5" y="3.5" width="19" height="7" rx="2" /><rect x="2.5" y="13.5" width="19" height="7" rx="2" />
            <path d="M6 7h.2M6 17h.2" stroke-linecap="round" />
          </> : <path d="M4 17V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v11M2 17h20l-1 2H3z" />}
        </svg>
      )}
      {machine || t('thisComputer')}
    </span>
  );
}

export function DiffCount({ added, removed }: { added: number; removed: number }) {
  return linearSkin.value
    ? <><span class="count-add">+{added}</span> <span class="count-del">−{removed}</span></>
    : <>{`+${added} −${removed}`}</>;
}
