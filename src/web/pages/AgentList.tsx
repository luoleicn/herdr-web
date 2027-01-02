import { useEffect, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { applyFilter, counts, type Filter } from '../agents-view';
import type { LiveState } from '../live';
import { AgentCard } from '../components/AgentCard';
import { MachineLabel } from '../components/ActivityLabels';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { FilterChips } from '../components/FilterChips';
import { OrderSheet } from '../components/OrderSheet';
import { SettingsButton } from '../components/SettingsButton';
import { machineOrder, machineProblems, machineSections } from '../home-order';
import { t, type MessageKey } from '../locale';
import { NEW_WORKSPACE_HASH, navigate, newAgentHash } from '../router';
import { usePullToRefresh } from '../use-pull-to-refresh';
import { linearSkin } from '../theme';

const reloadPage = () => window.location.reload();
const refreshLabels = { pulling: 'pullRefresh', armed: 'releaseRefresh', refreshing: 'refreshing' } as const satisfies Record<string, MessageKey>;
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
  const [arranging, setArranging] = useState(false);
  const [now, setNow] = useState(Date.now());
  const refresh = usePullToRefresh(reloadPage, !settingsOpen && !arranging);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const groups = props.snapshot?.groups ?? [];
  const totals = counts(groups);
  const filtered = linearSkin.value && filter !== 'all';
  const machines = props.snapshot ? machineSections(props.snapshot, machineOrder.value) : [];
  const movable = machines.length > 1 || machines.some((m) => m.groups.length > 1);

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
          <SettingsButton deviceName={props.deviceName} onLogout={props.onLogout} onOpenChange={setSettingsOpen}
            onArrange={movable ? () => setArranging(true) : undefined} />
        </div>
      </div>
      <FilterChips value={filter} counts={totals} onChange={setFilter} />
      {props.snapshot === null && <div class="center-note">{t('loading')}</div>}
      {props.snapshot?.herdr === 'ok' && filtered && !totals[filter] && (
        <div class="filter-empty" role="status">
          {t('noFilteredAgents')}
          <button type="button" onClick={() => setFilter('all')}>{t('showAllAgents')}</button>
        </div>
      )}
      {machines.flatMap((m) => [...applyFilter(m.groups, filter).map((g) => filtered && !g.agents.length ? null : (
        <section key={g.workspaceId}>
          <div class="ws">
            <span>{g.label}<MachineLabel machine={g.machine} local /></span>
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
      )), m.state !== 'ok' && (
        <section key={`machine:${m.name}`}>
          <div class="ws"><span><MachineLabel machine={m.name} /></span></div>
          <div class="ws-empty" role="status">{t(machineProblems[m.state], { name: m.name })}</div>
        </section>
      )])}
      {arranging && props.snapshot && (
        <OrderSheet snapshot={props.snapshot} displayName={props.displayName} onClose={() => setArranging(false)} />
      )}
    </div>
  );
}
