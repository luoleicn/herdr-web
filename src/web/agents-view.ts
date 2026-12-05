import type { AgentStatus, AgentSummary, WorkspaceGroup } from '../shared/types';

export type Filter = 'all' | 'blocked' | 'working' | 'done';

const MATCH: Record<Filter, (a: AgentSummary) => boolean> = {
  all: () => true,
  blocked: (a) => a.status === 'blocked',
  working: (a) => a.status === 'working',
  done: (a) => a.status === 'done' || (a.unseen && a.status !== 'blocked' && a.status !== 'working'),
};

export function applyFilter(groups: WorkspaceGroup[], f: Filter): WorkspaceGroup[] {
  if (f === 'all') return groups;
  return groups.map((g) => ({ ...g, agents: g.agents.filter(MATCH[f]) }));
}

export function counts(groups: WorkspaceGroup[]): Record<Filter, number> {
  const all = groups.flatMap((g) => g.agents);
  return {
    all: all.length,
    blocked: all.filter(MATCH.blocked).length,
    working: all.filter(MATCH.working).length,
    done: all.filter(MATCH.done).length,
  };
}

export function relativeTimeZh(ts: number | null, now: number): string {
  if (ts === null) return '';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

const LABELS: Record<AgentStatus, string> = {
  idle: '空闲',
  working: '进行中',
  blocked: '等你确认',
  done: '完成',
  unknown: '未知',
};

export function statusLabel(s: AgentStatus): string {
  return LABELS[s];
}

export function kindName(kind: string): string {
  if (kind === 'claude') return 'Claude';
  if (kind === 'codex') return 'Codex';
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}
