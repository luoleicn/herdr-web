// 登录后的全局状态：一条实时连接 + 列表快照 + 当前画面。
import { signal } from '@preact/signals';
import type { AgentsSnapshot, ScreenSnapshot, ServerMsg } from '../shared/types';
import { createLive, type LiveHandle, type LiveState } from './live';

export const snapshot = signal<AgentsSnapshot | null>(null);
export const liveState = signal<LiveState>('connecting');
export const screen = signal<ScreenSnapshot | null>(null);
export const activity = signal<Pick<Extract<ServerMsg, { type: 'activity' }>, 'paneId' | 'activity'> | null>(null);

type ChatListener = (m: Extract<ServerMsg, { type: 'chat_upsert' | 'chat_reset' }>) => void;
const chatListeners = new Set<ChatListener>();

export function onChat(fn: ChatListener): () => void {
  chatListeners.add(fn);
  return () => chatListeners.delete(fn);
}

export function handleServerMsg(m: ServerMsg): void {
  if (m.type === 'agents') snapshot.value = m.snapshot;
  else if (m.type === 'screen') screen.value = m.snapshot;
  else if (m.type === 'activity') activity.value = m;
  else if (m.type === 'chat_upsert' || m.type === 'chat_reset') {
    for (const fn of chatListeners) fn(m);
  }
}

let live: LiveHandle | null = null;
const touch = () => live?.touch();

export function ensureLive(): LiveHandle {
  if (live) return live;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  live = createLive({
    url: `${proto}//${location.host}/herdr/api/live`,
    onState: (s) => {
      liveState.value = s;
      if (s !== 'open') activity.value = null;
    },
    onMessage: handleServerMsg,
  });
  window.addEventListener('pointerdown', touch, { passive: true });
  window.addEventListener('keydown', touch);
  return live;
}

export function stopLive(): void {
  live?.close();
  live = null;
  window.removeEventListener('pointerdown', touch);
  window.removeEventListener('keydown', touch);
  snapshot.value = null;
  screen.value = null;
  activity.value = null;
}
