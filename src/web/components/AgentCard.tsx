import { memo } from 'preact/compat';
import type { AgentSummary } from '../../shared/types';
import { relativeTime, statusLabel, turnDuration, turnLine } from '../agents-view';
import { t } from '../locale';
import { agentHash, navigate } from '../router';
import { AgentIcon } from './AgentIcon';
import { CodexThreadLabel } from './CodexThreadLabel';

export const AgentCard = memo(function AgentCard(props: { agent: AgentSummary; now: number }) {
  const a = props.agent;
  const cls = ['item', a.status === 'blocked' ? 'blocked' : ''].filter(Boolean).join(' ');
  // 运行中：时间是这一轮跑了多久，内容是第几步和最新动作（最后活动总是「刚刚」，没有信息量）
  const turn = a.status === 'working' ? a.turn : undefined;
  const time = (turn && turnDuration(turn.startedAt, props.now)) || relativeTime(a.lastActivityAt, props.now);
  const detail = turn ? turnLine(a) : a.preview;
  return (
    <div class={cls} role="button" tabIndex={0} onClick={() => navigate(agentHash(a.paneId))}>
      <AgentIcon kind={a.kind} status={a.status} />
      <div class="mid">
        <div class={a.codexThread ? 'tr has-thread' : 'tr'}>
          <div class="t">{a.title}</div>
          {a.codexThread && <CodexThreadLabel mode={a.codexThread} />}
          <span class="time">{time}</span>
        </div>
        <div class="p">
          <span class={`st ${a.recentlyDone ? 'done' : a.status}`}>
            {a.recentlyDone ? t('recentlyDone') : statusLabel(a.status)}
          </span>
          {detail ? ` · ${detail}` : ''}
        </div>
      </div>
    </div>
  );
});
