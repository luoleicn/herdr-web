// 登录后的全局状态：一条实时连接 + 列表快照 + 当前画面。
import { signal } from '@preact/signals';
import type { AgentsSnapshot, ChatItem, ScreenSnapshot } from '../shared/types';
import { createLive, type LiveHandle, type LiveState } from './live';

export const snapshot = signal<AgentsSnapshot | null>(null);
export const liveState = signal<LiveState>('connecting');
export const screen = signal<ScreenSnapshot | null>(null);

type ChatListener = (paneId: string, items: ChatItem[]) => void;
const chatListeners = new Set<ChatListener>();

export function onChat(fn: ChatListener): () => void {
  chatListeners.add(fn);
  return () => chatListeners.delete(fn);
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
    },
    onMessage: (m) => {
      if (m.type === 'agents') snapshot.value = m.snapshot;
      else if (m.type === 'screen') screen.value = m.snapshot;
      else if (m.type === 'chat_upsert') for (const fn of chatListeners) fn(m.paneId, m.items);
    },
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
}
