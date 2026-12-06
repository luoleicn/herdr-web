export type Route =
  | { name: 'list' }
  | { name: 'agent'; paneId: string }
  | { name: 'login' }
  | { name: 'enroll' }
  | { name: 'new-workspace' }
  | { name: 'new-agent'; workspaceId: string; rootPaneId: string | null };

export const NEW_WORKSPACE_HASH = '#/new-workspace';

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h === '/login') return { name: 'login' };
  if (h === '/enroll') return { name: 'enroll' };
  if (h === '/new-workspace') return { name: 'new-workspace' };
  const ws = /^\/workspace\/([^/?]+)\/new(?:\?root=([^&]+))?$/.exec(h);
  if (ws) {
    try {
      return { name: 'new-agent', workspaceId: decodeURIComponent(ws[1]!), rootPaneId: ws[2] ? decodeURIComponent(ws[2]) : null };
    } catch {
      return { name: 'list' };
    }
  }
  const m = /^\/agent\/(.+)$/.exec(h);
  if (m) {
    try {
      return { name: 'agent', paneId: decodeURIComponent(m[1]!) };
    } catch {
      return { name: 'list' };
    }
  }
  return { name: 'list' };
}

export function agentHash(paneId: string): string {
  return `#/agent/${encodeURIComponent(paneId)}`;
}

/** 在某个工作区新建 agent；rootPaneId 是刚新建的工作区自带的空终端。 */
export function newAgentHash(workspaceId: string, rootPaneId?: string): string {
  const base = `#/workspace/${encodeURIComponent(workspaceId)}/new`;
  return rootPaneId ? `${base}?root=${encodeURIComponent(rootPaneId)}` : base;
}

export function navigate(hash: string): void {
  if (location.hash !== hash) location.hash = hash;
}
