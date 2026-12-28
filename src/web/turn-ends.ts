// 对话按提问分成一轮一轮：哪条消息开始新的一轮，每一轮在哪条内容、什么时候结束。
import { startsTurnText } from '../shared/turn';
import type { ChatItem } from '../shared/types';

export interface TurnEnd {
  /** 这一轮提问的时间；提问还没加载进来时为 null。 */
  startedAt: number | null;
  at: number;
  /** 停在工具调用上：记录里只有它开始的时间，实际结束得更晚。 */
  startOnly: boolean;
}

/** 用户发起新一轮的消息；中途补充、中断标记和对选择题的回答仍属于原来的一轮。 */
export function startsTurn(item: ChatItem): boolean {
  return item.kind === 'user' && !item.midTurn && (startsTurnText(item.text) || !!item.images?.length || !!item.files?.length);
}

/**
 * 每一轮最后一条内容的 id 和结束时间。lastSettled 为 false 时最后一轮还在进行，或末尾没有加载，不给出。
 * 压缩摘要可能在回复很久以后才写入，中途补充是用户发的，都不算这一轮的结束。
 */
export function turnEnds(items: ChatItem[], lastSettled: boolean): Map<string, TurnEnd> {
  const ends = new Map<string, TurnEnd>();
  let startedAt: number | null = null;
  let last: ChatItem | null = null;
  const close = () => {
    if (last && last.ts !== null) ends.set(last.id, { startedAt, at: last.ts, startOnly: last.kind === 'tool' });
  };
  for (const item of items) {
    if (startsTurn(item)) {
      close();
      startedAt = item.ts;
      last = null;
    } else if (item.kind !== 'compact' && !(item.kind === 'user' && item.midTurn)) {
      last = item;
    }
  }
  if (lastSettled) close();
  return ends;
}
