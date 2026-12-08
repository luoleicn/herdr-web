import { t, type MessageKey } from './locale';
import type { AgentStatus, AgentSummary, WorkspaceGroup } from '../shared/types';

export type Filter = 'all' | 'blocked' | 'working' | 'done';

const MATCH: Record<Filter, (a: AgentSummary) => boolean> = {
  all: () => true,
  blocked: (a) => a.status === 'blocked',
  working: (a) => a.status === 'working',
  done: (a) => a.status === 'done' || (a.unseen && a.status !== 'blocked' && a.status !== 'working'),
};

/** 这一轮跑了多久，精确到分钟；不知道开始时间时为空。 */
export function turnDuration(startedAt: number | null, now: number): string {
  if (startedAt === null) return '';
  const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000);
  if (minutes < 1) return t('turnUnderMinute');
  if (minutes < 60) return t('turnMinutes', { minutes });
  return t('turnHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

/** 运行中的 agent：第几步 · 最新动作（步数不知道或还没有第一步时只有动作）。 */
export function turnLine(a: AgentSummary): string {
  const steps = a.turn?.steps;
  return [typeof steps === 'number' && steps > 0 ? t('turnStep', { n: steps }) : '', a.preview].filter(Boolean).join(' · ');
}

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

export function relativeTime(ts: number | null, now: number): string {
  if (ts === null) return '';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return t('justNow');
  if (s < 3600) return t('minutesAgo', { count: Math.floor(s / 60) });
  if (s < 86400) return t('hoursAgo', { count: Math.floor(s / 3600) });
  return t(s < 172800 ? 'dayAgo' : 'daysAgo', { count: Math.floor(s / 86400) });
}

const LABELS: Record<AgentStatus, MessageKey> = {
  idle: 'idle',
  working: 'running',
  blocked: 'needsInput',
  done: 'done',
  unknown: 'unknown',
};

export function statusLabel(s: AgentStatus): string {
  return t(LABELS[s]);
}

export function kindName(kind: string): string {
  if (kind === 'claude') return 'Claude';
  if (kind === 'codex') return 'Codex';
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}
