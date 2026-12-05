export type Route =
  | { name: 'list' }
  | { name: 'agent'; paneId: string }
  | { name: 'login' }
  | { name: 'enroll' };

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h === '/login') return { name: 'login' };
  if (h === '/enroll') return { name: 'enroll' };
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

export function navigate(hash: string): void {
  if (location.hash !== hash) location.hash = hash;
}
