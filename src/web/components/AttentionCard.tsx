import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AgentSummary, WorkspaceGroup } from '../../shared/types';
import { kindName, relativeTime } from '../agents-view';
import { t } from '../locale';
import { agentHash, navigate } from '../router';

interface WaitingTask {
  agent: AgentSummary;
  workspace: string;
  machine: string;
}

/** 只使用首页已有的快照。没有时间戳时保留列表中的先后次序。 */
function oldest(groups: WorkspaceGroup[], local: string): WaitingTask | null {
  let first: WaitingTask | null = null;
  for (const group of groups) {
    for (const agent of group.agents) {
      if (agent.status !== 'blocked') continue;
      if (!first || (agent.lastActivityAt ?? Infinity) < (first.agent.lastActivityAt ?? Infinity)) {
        first = { agent, workspace: group.label, machine: group.machine ?? local };
      }
    }
  }
  return first;
}

function same(a: WaitingTask | null, b: WaitingTask | null) {
  return a === b || !!(a && b && a.agent.paneId === b.agent.paneId && a.agent.lastActivityAt === b.agent.lastActivityAt
    && a.agent.title === b.agent.title && a.agent.preview === b.agent.preview && a.agent.kind === b.agent.kind
    && a.workspace === b.workspace && a.machine === b.machine);
}

/** 手指按下、下拉刷新和翻看列表时冻结卡片，不让新请求移到手指下。 */
export function useAttention(groups: WorkspaceGroup[], local: string, enabled: boolean, paused: boolean) {
  const next = enabled ? oldest(groups, local) : null;
  const latest = useRef(next);
  latest.current = next;
  const [shown, setShown] = useState(next);
  const locked = useRef(false);
  useLayoutEffect(() => {
    if (!enabled) {
      setShown(null);
      return;
    }
    if (paused) return;
    let timer: number | undefined;
    let touching = false;
    function settle() {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (touching || window.scrollY > 0) return;
        locked.current = false;
        setShown((previous) => same(previous, latest.current) ? previous : latest.current);
      }, 180);
    }
    function start() { touching = true; locked.current = true; }
    function end() { touching = false; settle(); }
    function scroll() {
      locked.current = true;
      if (window.scrollY <= 0) settle();
    }
    window.addEventListener('pointerdown', start, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('blur', end);
    window.addEventListener('scroll', scroll, { passive: true });
    return () => {
      clearTimeout(timer);
      locked.current = false;
      window.removeEventListener('pointerdown', start, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      window.removeEventListener('blur', end);
      window.removeEventListener('scroll', scroll);
    };
  }, [enabled, paused]);
  useLayoutEffect(() => {
    if (enabled && !paused && !locked.current && window.scrollY <= 0 && !same(shown, next)) setShown(next);
  });
  if (!enabled || !shown) return null;
  return { request: shown, stale: !same(shown, next) };
}

export function AttentionCard(props: {
  request: WaitingTask;
  stale: boolean;
  total: number;
  now: number;
  onFilter(): void;
}) {
  const { agent, workspace, machine } = props.request;
  return (
    <div class="attention">
      <div class="attention-top">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" /><path d="M12 6.5V12l4 2.5" />
        </svg>
        <strong>{t('needsInput')}</strong>
        <time>{props.stale ? t('approvalExpired') : relativeTime(agent.lastActivityAt, props.now)}</time>
        {props.total > 1 && <button type="button" disabled={props.stale} onClick={props.onFilter}>
          {t('otherApprovals', { count: props.total - 1 })}
        </button>}
      </div>
      <button class="attention-open" type="button" disabled={props.stale} onClick={() => {
        if (!props.stale) navigate(agentHash(agent.paneId));
      }}>
        <span class="attention-copy">
          <strong>{agent.title}</strong>
          <span class="attention-origin">
            <b>{machine}</b><span>{workspace} · {kindName(agent.kind)}</span>
          </span>
          {agent.preview && <span class="attention-preview mono">{agent.preview}</span>}
        </span>
        <span class="attention-arrow" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 12h16m-7-7 7 7-7 7" />
          </svg>
        </span>
      </button>
    </div>
  );
}
