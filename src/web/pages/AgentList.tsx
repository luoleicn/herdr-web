import { useEffect, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import type { MachineState } from '../../shared/machines';
import { applyFilter, counts, type Filter } from '../agents-view';
import type { LiveState } from '../live';
import { AgentCard } from '../components/AgentCard';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { FilterChips } from '../components/FilterChips';
import { SettingsButton } from '../components/SettingsButton';
import { t, type MessageKey } from '../locale';
import { NEW_WORKSPACE_HASH, navigate, newAgentHash } from '../router';
import { usePullToRefresh } from '../use-pull-to-refresh';

const reloadPage = () => window.location.reload();
const refreshLabels = { pulling: 'pullRefresh', armed: 'releaseRefresh', refreshing: 'refreshing' } as const satisfies Record<string, MessageKey>;
/** 远程机器上没有 agent 可显示时的原因。 */
const machineProblems = {
  connecting: 'machineConnecting',
  unreachable: 'machineUnreachable',
  outdated: 'machineOutdated',
  herdr_unavailable: 'machineHerdrDown',
  herdr_incompatible: 'machineHerdrIncompatible',
} as const satisfies Record<Exclude<MachineState, 'ok'>, MessageKey>;

export function AgentList(props: {
  snapshot: AgentsSnapshot | null;
  live: LiveState;
  displayName: string;
  deviceName?: string;
  onResume(): void;
  onLogout(): void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const refresh = usePullToRefresh(reloadPage, !settingsOpen);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const groups = props.snapshot?.groups ?? [];
  const shown = applyFilter(groups, filter);
  const machines = props.snapshot?.machines ?? [];

  return (
    <div class="page agent-home" ref={refresh.ref}>
      <div class="pull-refresh" role="status">{refresh.status !== 'idle' && t(refreshLabels[refresh.status])}</div>
      <div class="lh">
        <div>
          <h2>Agents</h2>
          <ConnectionBanner
            live={props.live}
            herdr={props.snapshot?.herdr ?? null}
            displayName={props.displayName}
            onResume={props.onResume}
          />
        </div>
        <div class="lh-actions">
          <button class="lh-action" aria-label={t('newWorkspace')} onClick={() => navigate(NEW_WORKSPACE_HASH)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <SettingsButton deviceName={props.deviceName} onLogout={props.onLogout} onOpenChange={setSettingsOpen} />
        </div>
      </div>
      <FilterChips value={filter} counts={counts(groups)} onChange={setFilter} />
      {props.snapshot === null && <div class="center-note">{t('loading')}</div>}
      {shown.map((g) => (
        <section key={g.workspaceId}>
          <div class="ws">
            <span>{g.label}{g.machine && <span class="ws-machine">{g.machine}</span>}</span>
            <span class="ws-count">
              {g.agents.length}
              <button class="ws-add" aria-label={t('newAgentIn', { workspace: g.label })} onClick={() => navigate(newAgentHash(g.workspaceId))}>+</button>
            </span>
          </div>
          {g.agents.length === 0 ? (
            <div class="ws-empty">{t('noAgents')}</div>
          ) : (
            <div class="list">
              {g.agents.map((a) => (
                <AgentCard key={a.paneId} agent={a} now={now} />
              ))}
            </div>
          )}
        </section>
      ))}
      {machines.map((m) => m.state !== 'ok' && (
        <section key={`machine:${m.name}`}>
          <div class="ws"><span><span class="ws-machine">{m.name}</span></span></div>
          <div class="ws-empty" role="status">{t(machineProblems[m.state], { name: m.name })}</div>
        </section>
      ))}
    </div>
  );
}
