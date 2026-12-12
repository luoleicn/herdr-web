import { memo } from 'preact/compat';
import type { AgentSummary } from '../../shared/types';
import { relativeTime, statusLabel, turnDuration, turnLine } from '../agents-view';
import { t } from '../locale';
import { agentHash, navigate } from '../router';
import { AgentIcon } from './AgentIcon';

export const AgentCard = memo(function AgentCard(props: { agent: AgentSummary; now: number }) {
  const a = props.agent;
  const cls = ['item', a.status === 'blocked' ? 'blocked' : '', a.unseen ? 'unseen' : ''].filter(Boolean).join(' ');
  // 运行中：时间是这一轮跑了多久，内容是第几步和最新动作（最后活动总是「刚刚」，没有信息量）
  const turn = a.status === 'working' ? a.turn : undefined;
  const time = (turn && turnDuration(turn.startedAt, props.now)) || relativeTime(a.lastActivityAt, props.now);
  const detail = turn ? turnLine(a) : a.preview;
  return (
    <div class={cls} role="button" tabIndex={0} onClick={() => navigate(agentHash(a.paneId))}>
      <AgentIcon kind={a.kind} status={a.status} />
      <div class="mid">
        <div class="tr">
          <div class="t">{a.title}</div>
          <span class="time">{time}</span>
        </div>
        <div class="p">
          {/* 完成后还没打开看过：排在运行中前面，标出来才知道为什么 */}
          {a.unseen && <span class="unread-tag">{t('unread')}</span>}
          <span class={`st ${a.status}`}>{statusLabel(a.status)}</span>
          {detail ? ` · ${detail}` : ''}
        </div>
      </div>
    </div>
  );
});
