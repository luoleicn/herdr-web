import type {
  AgentsSnapshot,
  ChatPage,
  ClientKey,
  ScreenSnapshot,
  TerminalOnly,
} from '../shared/types';

const BASE = '/herdr/api';

/** 连不上电脑：网络错误、502/504，或拿到的不是 JSON（nginx 的离线页）。 */
export class OfflineError extends Error {
  constructor(reason: string) {
    super(`offline: ${reason}`);
    this.name = 'OfflineError';
  }
}

export class AuthError extends Error {
  constructor() {
    super('unauthorized');
    this.name = 'AuthError';
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== 'GET') headers.set('content-type', 'application/json');
  let res: Response;
  try {
    res = await fetch(BASE + path, { ...init, headers, credentials: 'same-origin' });
  } catch {
    throw new OfflineError('network');
  }
  if (res.status === 502 || res.status === 504) throw new OfflineError(`http ${res.status}`);
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) throw new OfflineError('not json');
  let body: { error?: string } | null;
  try {
    body = (await res.json()) as { error?: string } | null;
  } catch {
    throw new OfflineError('bad json');
  }
  if (res.status === 401) throw new AuthError();
  if (!res.ok) throw new ApiError(res.status, body?.error ?? 'unknown');
  return body as T;
}

const post = <T>(path: string, body: unknown = {}) =>
  apiFetch<T>(path, { method: 'POST', body: JSON.stringify(body) });

const pane = (id: string) => `/agents/${encodeURIComponent(id)}`;

export interface Me {
  authenticated: boolean;
  deviceName?: string;
  displayName: string;
}

export type Ok = { ok: true };

export const api = {
  me: () => apiFetch<Me>('/me'),
  agents: () => apiFetch<AgentsSnapshot>('/agents'),
  chat: (paneId: string, before?: number) =>
    apiFetch<ChatPage | TerminalOnly>(`${pane(paneId)}/chat${before === undefined ? '' : `?before=${before}`}`),
  screen: (paneId: string) => apiFetch<ScreenSnapshot>(`${pane(paneId)}/screen`),
  prompt: (paneId: string, text: string) => post<Ok>(`${pane(paneId)}/prompt`, { text }),
  keys: (paneId: string, keys: ClientKey[]) => post<Ok>(`${pane(paneId)}/keys`, { keys }),
  text: (paneId: string, text: string) => post<Ok>(`${pane(paneId)}/text`, { text }),
  reject: (paneId: string, text: string) => post<Ok>(`${pane(paneId)}/reject`, { text }),
  enrollOptions: (code: string, deviceName: string) =>
    post<{ options: unknown }>('/auth/enroll/options', { code, deviceName }),
  enrollVerify: (code: string, response: unknown) => post<Ok>('/auth/enroll/verify', { code, response }),
  loginOptions: () => post<{ challengeId: string; options: unknown }>('/auth/login/options'),
  loginVerify: (challengeId: string, response: unknown) => post<Ok>('/auth/login/verify', { challengeId, response }),
  logout: () => post<Ok>('/auth/logout'),
};
