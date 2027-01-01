// 登录后的全局状态：一条实时连接 + 列表快照 + 当前画面。
import { signal } from '@preact/signals';
import type { AgentsDelta, AgentsSnapshot, ScreenSnapshot, ServerMsg } from '../shared/types';
import { createLive, type LiveHandle, type LiveState } from './live';

export const snapshot = signal<AgentsSnapshot | null>(null);
export const liveState = signal<LiveState>('connecting');
export const screen = signal<ScreenSnapshot | null>(null);
export const activity = signal<Pick<Extract<ServerMsg, { type: 'activity' }>, 'paneId' | 'activity'> | null>(null);
/** Claude Code 给出的下一句建议。 */
export const suggestion = signal<Pick<Extract<ServerMsg, { type: 'suggestion' }>, 'paneId' | 'text'> | null>(null);
export const pendingInputs = signal<Pick<Extract<ServerMsg, { type: 'pending_inputs' }>, 'paneId' | 'transcriptId' | 'pending'> | null>(null);

type ChatListener = (m: Extract<ServerMsg, { type: 'chat_upsert' | 'chat_reset' }>) => void;
const chatListeners = new Set<ChatListener>();

export function onChat(fn: ChatListener): () => void {
  chatListeners.add(fn);
  return () => chatListeners.delete(fn);
}

// 无法完整应用时保留上一份快照。调用方随后按现有退避策略重新连接，获取完整列表。
export function mergeAgents(base: AgentsSnapshot, delta: AgentsDelta): AgentsSnapshot {
  if (!Array.isArray(delta.changed) || delta.changed.some((a) => !a || typeof a.paneId !== 'string')) return base;
  if (delta.layout !== undefined && (!Array.isArray(delta.layout) ||
      delta.layout.some((g) => !g || typeof g.workspaceId !== 'string' || !Array.isArray(g.panes)))) return base;
  const updates = new Map(delta.changed.map((agent) => [agent.paneId, agent]));
  if (updates.size !== delta.changed.length) return base;
  if (delta.layout) {
    const available = new Map(updates);
    for (const group of base.groups) {
      for (const agent of group.agents) if (!available.has(agent.paneId)) available.set(agent.paneId, agent);
    }
    const groups: AgentsSnapshot['groups'] = [];
    const workspaces = new Set<string>();
    for (const { workspaceId, label, machine, panes } of delta.layout) {
      if (workspaces.has(workspaceId)) return base;
      workspaces.add(workspaceId);
      const agents = [];
      for (const id of panes) {
        const agent = available.get(id);
        if (!agent || agent.workspaceId !== workspaceId) return base;
        agents.push(agent);
        available.delete(id);
        updates.delete(id);
      }
      groups.push({ workspaceId, label, ...(machine ? { machine } : {}), agents });
    }
    return updates.size ? base : { ...base, groups };
  }
  const groups = base.groups.map((group) => {
    if (!group.agents.some((a) => updates.has(a.paneId))) return group;
    const agents = group.agents.map((a) => {
      const update = updates.get(a.paneId);
      if (!update || update.workspaceId !== group.workspaceId) return a;
      updates.delete(a.paneId);
      return update;
    });
    return { ...group, agents };
  });
  return updates.size ? base : { ...base, groups };
}

/** 先在页面上换好顺序，herdr 的新编号稍后随实时连接到达。ids 是同一台机器上的工作区。 */
export function reorderWorkspaces(ids: string[]): void {
  const base = snapshot.peek();
  if (!base) return;
  const groups = new Map(base.groups.map((g) => [g.workspaceId, g]));
  const next = ids.filter((id) => groups.has(id));
  const moving = new Set(next);
  snapshot.value = { ...base, groups: base.groups.map((g) => moving.has(g.workspaceId) ? groups.get(next.shift()!)! : g) };
}

export function handleServerMsg(m: ServerMsg): false | void {
  if (m.type === 'agents') snapshot.value = m.snapshot;
  else if (m.type === 'agents_delta') {
    const base = snapshot.peek();
    if (!base) return false;
    const merged = mergeAgents(base, m);
    if (merged === base) return false;
    snapshot.value = merged;
  } else if (m.type === 'screen') screen.value = m.snapshot;
  else if (m.type === 'activity') activity.value = m;
  else if (m.type === 'suggestion') suggestion.value = m;
  else if (m.type === 'pending_inputs') pendingInputs.value = m;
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
      if (s !== 'open') {
        activity.value = null;
        suggestion.value = null;
        pendingInputs.value = null;
        if (screen.peek()?.question || screen.peek()?.questionShortcut) screen.value = null;
      }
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
  liveState.value = 'connecting';
  snapshot.value = null;
  screen.value = null;
  activity.value = null;
  suggestion.value = null;
  pendingInputs.value = null;
}
