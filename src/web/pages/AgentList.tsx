import { useEffect, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { applyFilter, counts, type Filter } from '../agents-view';
import type { LiveState } from '../live';
import { AgentCard } from '../components/AgentCard';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { FilterChips } from '../components/FilterChips';
import { ThemePicker } from '../components/ThemePicker';
import { NEW_WORKSPACE_HASH, navigate, newAgentHash } from '../router';
import { usePullToRefresh } from '../use-pull-to-refresh';

const reloadPage = () => window.location.reload();
const refreshLabels = { idle: '', pulling: '下拉刷新', armed: '松手刷新', refreshing: '正在刷新…' };

export function AgentList(props: {
  snapshot: AgentsSnapshot | null;
  live: LiveState;
  displayName: string;
  deviceName?: string;
  onResume(): void;
  onLogout(): void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [menu, setMenu] = useState(false);
  const [now, setNow] = useState(Date.now());
  const refresh = usePullToRefresh(reloadPage, !menu);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const groups = props.snapshot?.groups ?? [];
  const shown = applyFilter(groups, filter);

  return (
    <div class="page agent-home" ref={refresh.ref}>
      <div class="pull-refresh" role="status">{refreshLabels[refresh.status]}</div>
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
          <button class="lh-action plus" aria-label="新建工作区" onClick={() => navigate(NEW_WORKSPACE_HASH)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <ThemePicker />
          <button class="lh-action" aria-label="账户" onClick={() => setMenu(!menu)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="8" r="4" />
              <path d="M4 21c0-4 3.6-7 8-7s8 3 8 7" />
            </svg>
          </button>
        </div>
      </div>
      {menu && (
        <>
          <div class="menu-backdrop" onClick={() => setMenu(false)} />
          <div class="menu" role="dialog">
            <div class="menu-title">已登录：{props.deviceName ?? '这台手机'}</div>
            <div class="menu-sub">退出后需要重新用 Face ID / 指纹登录</div>
            <button
              class="btn dan"
              onClick={() => {
                setMenu(false);
                props.onLogout();
              }}
            >
              退出登录
            </button>
            <button class="btn sec" onClick={() => setMenu(false)}>
              取消
            </button>
          </div>
        </>
      )}
      <FilterChips value={filter} counts={counts(groups)} onChange={setFilter} />
      {props.snapshot === null && <div class="center-note">加载中…</div>}
      {shown.map((g) => (
        <section key={g.workspaceId}>
          <div class="ws">
            <span>{g.label}</span>
            <span class="ws-count">
              {g.agents.length}
              <button class="ws-add" aria-label={`在 ${g.label} 新建 agent`} onClick={() => navigate(newAgentHash(g.workspaceId))}>＋</button>
            </span>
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
