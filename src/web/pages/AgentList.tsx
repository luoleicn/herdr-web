import { useEffect, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { applyFilter, counts, type Filter } from '../agents-view';
import type { LiveState } from '../live';
import { AgentCard } from '../components/AgentCard';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { FilterChips } from '../components/FilterChips';

export function AgentList(props: {
  snapshot: AgentsSnapshot | null;
  live: LiveState;
  displayName: string;
  onResume(): void;
  onLogout(): void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const groups = props.snapshot?.groups ?? [];
  const shown = applyFilter(groups, filter);

  return (
    <div class="page">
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
        <button class="avatar" aria-label="退出登录" onClick={props.onLogout}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
          </svg>
        </button>
      </div>
      <FilterChips value={filter} counts={counts(groups)} onChange={setFilter} />
      {props.snapshot === null && <div class="center-note">加载中…</div>}
      {shown.map((g) => (
        <section key={g.workspaceId}>
          <div class="ws">
            <span>{g.label}</span>
            <span>{g.agents.length}</span>
          </div>
          {g.agents.length === 0 ? (
            <div class="ws-empty">没有 agent</div>
          ) : (
            <div class="list">
              {g.agents.map((a) => (
                <AgentCard key={a.paneId} agent={a} now={now} />
              ))}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
