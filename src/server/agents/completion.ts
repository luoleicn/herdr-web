// 从相邻两次轮询判断：什么时候进入等待确认，哪些任务刚刚完成。只有状态转换，不读文件也不发请求。
import type { AgentStatus } from '../../shared/types.js';
import type { RawAgent } from '../herdr/types.js';
import { isPendingReason, type TranscriptRef } from './locate.js';

export const RECENTLY_DONE_MS = 10 * 60_000;

export interface ChangeState {
  seq: number;
  status: AgentStatus;
  /** 状态序号最近一次变化的时间；第一次看到时不知道，为 null。 */
  at: number | null;
  blockedAt: number | null;
}

export function observeChange(prev: ChangeState | undefined, a: RawAgent, now: number): ChangeState {
  const next = { seq: a.state_change_seq, status: a.agent_status };
  if (!prev) return { ...next, at: null, blockedAt: null };
  const seqChanged = prev.seq !== next.seq;
  const entered = seqChanged || prev.status !== next.status;
  return {
    ...next,
    at: seqChanged ? now : prev.at,
    blockedAt: next.status !== 'blocked' ? null : entered ? now : prev.blockedAt,
  };
}

export interface CompletionState {
  seq: number;
  terminalId: string | null;
  agent: string;
  session: string;
  path: string | null;
  at: number | null;
  invalidated: boolean;
}

export interface CompletionInput {
  raw: RawAgent;
  session: string;
  ref: TranscriptRef;
  /** 最后一条回复的时间；最后一条不是回复时为 null。 */
  replyAt: number | null;
  /** 距上次轮询多久；第一次轮询为 null。 */
  pollGap: number | null;
  now: number;
}

/** completedAt：这一轮的完成时间；还没完成、已经开始下一轮或换了会话时为 null。 */
export function trackCompletion(prev: CompletionState | undefined, i: CompletionInput): { state: CompletionState; completedAt: number | null } {
  const { raw, session, ref, now } = i;
  const seq = typeof raw.completion_seq === 'number' && Number.isSafeInteger(raw.completion_seq) && raw.completion_seq > 0
    ? raw.completion_seq : 0;
  const terminalId = raw.terminal_id ?? null;
  const path = ref.format ? ref.path : null;
  const pending = ref.format === null && isPendingReason(ref.reason);
  const finishable = raw.agent_status === 'done' || raw.agent_status === 'idle';

  let at: number | null = null;
  let invalidated = false;
  let storedPath = path;

  if (!prev) {
    invalidated = !finishable;
  } else if (seq > 0 && seq !== prev.seq) {
    // 观测到新一轮完成（含重启后序号归零再递增）
    invalidated = !finishable;
    if (finishable && !ref.format && i.pollGap !== null && i.pollGap <= RECENTLY_DONE_MS) at = now;
  } else if (!finishable) {
    // 开始新一轮工作、进入等待确认或状态未知：退出「刚完成」
    invalidated = true;
  } else {
    const switched =
      prev.terminalId !== terminalId ||
      prev.agent !== raw.agent ||
      prev.session !== session ||
      (prev.path !== null && path !== prev.path && !(path === null && pending));
    if (switched) {
      invalidated = true;
    } else {
      invalidated = prev.invalidated;
      at = prev.at;
      if (path === null && pending) storedPath = prev.path;
    }
  }

  // Herdr 的完成信号可能早于回复写完。后续轮询可以补齐时间，纯元数据更新不能延长窗口。
  if (ref.format && finishable && !invalidated && seq > 0) at = i.replyAt;
  return {
    state: { seq, terminalId, agent: raw.agent, session, path: storedPath, at, invalidated },
    completedAt: finishable && !invalidated && seq > 0 ? at : null,
  };
}

export function isRecentlyDone(completedAt: number | null, now: number): boolean {
  return completedAt !== null && completedAt <= now && now - completedAt <= RECENTLY_DONE_MS;
}
