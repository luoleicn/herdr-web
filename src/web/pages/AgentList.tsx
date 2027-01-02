import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { applyFilter, counts, type Filter } from '../agents-view';
import type { LiveState } from '../live';
import { AgentCard } from '../components/AgentCard';
import { AttentionCard, useAttention } from '../components/AttentionCard';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { FilterChips } from '../components/FilterChips';
import { OrderSheet } from '../components/OrderSheet';
import { SettingsButton } from '../components/SettingsButton';
import { machineOrder, machineProblems, machineSections } from '../home-order';
import { t, type MessageKey } from '../locale';
import { NEW_WORKSPACE_HASH, navigate, newAgentHash } from '../router';
import { usePullToRefresh } from '../use-pull-to-refresh';
import { skinPreference } from '../theme';

export interface HomePosition { filter: Filter; top: number }

const reloadPage = () => window.location.reload();
const refreshLabels = { pulling: 'pullRefresh', armed: 'releaseRefresh', refreshing: 'refreshing' } as const satisfies Record<string, MessageKey>;
export function AgentList(props: {
  position?: HomePosition;
  snapshot: AgentsSnapshot | null;
  live: LiveState;
  displayName: string;
  deviceName?: string;
  onResume(): void;
  onLogout(): void;
}) {
  const ios = skinPreference.value === 'ios';
  const [filter, setFilter] = useState<Filter>(() => ios && props.position ? props.position.filter : 'all');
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
  const attention = useAttention(groups, props.displayName || t('thisComputer'), ios && filter === 'all',
    settingsOpen || arranging || refresh.status !== 'idle');
  const machines = props.snapshot ? machineSections(props.snapshot, machineOrder.value) : [];
  const movable = machines.length > 1 || machines.some((m) => m.groups.length > 1);
  const hideEmpty = ios && filter !== 'all';

  // 只在本次登录期间记住滚动位置。滚动不触发整张列表的渲染。
  useLayoutEffect(() => {
    const page = refresh.ref.current;
    if (!ios || !page) return;
    const position = props.position;
    if (position?.top) window.scrollTo(0, position.top);
    const scroll = () => {
      const top = Math.max(0, window.scrollY);
      if (position) position.top = top;
      page.toggleAttribute('data-collapsed', top >= 40);
    };
    scroll();
    window.addEventListener('scroll', scroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', scroll);
      page.removeAttribute('data-collapsed');
    };
  }, [ios, refresh.ref, props.position]);

  function chooseFilter(next: Filter) {
    if (ios && props.position) props.position.filter = next;
    setFilter(next);
  }

  return (
    <div class="page agent-home" ref={refresh.ref}>
      <div class="pull-refresh" role="status">{refresh.status !== 'idle' && t(refreshLabels[refresh.status])}</div>
      <div class="lh">
        <div>
          {!ios && <h2>Agents</h2>}
          <ConnectionBanner
            live={props.live}
            herdr={props.snapshot?.herdr ?? null}
            displayName={props.displayName}
            onResume={props.onResume}
          />
        </div>
        {ios && <span class="home-compact-title" aria-hidden="true">Agents</span>}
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
      {ios && <h2 class="home-large-title">Agents</h2>}
      {attention && <AttentionCard {...attention} total={totals.blocked} now={now} onFilter={() => chooseFilter('blocked')} />}
      <FilterChips value={filter} counts={totals} onChange={chooseFilter} />
      {props.snapshot === null && <div class="center-note">{t('loading')}</div>}
      {props.snapshot && hideEmpty && !totals[filter] && <div class="ws-empty" role="status">{t('emptyFilter')}</div>}
      {machines.flatMap((m) => [...applyFilter(m.groups, filter).map((g) => hideEmpty && !g.agents.length ? null : (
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
                <AgentCard key={a.paneId} agent={a} now={now}
                  summarized={!!attention && !attention.stale && a.paneId === attention.request.agent.paneId} />
              ))}
            </div>
          )}
        </section>
      )), m.state !== 'ok' && (
        <section key={`machine:${m.name}`}>
          <div class="ws"><span><span class="ws-machine">{m.name}</span></span></div>
          <div class="ws-empty" role="status">{t(machineProblems[m.state], { name: m.name })}</div>
        </section>
      )])}
      {arranging && props.snapshot && (
        <OrderSheet snapshot={props.snapshot} displayName={props.displayName} onClose={() => setArranging(false)} />
      )}
    </div>
  );
}
