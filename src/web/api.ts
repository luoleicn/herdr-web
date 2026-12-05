import type {
  AgentsSnapshot,
  AgentPage,
  ChatCursor,
  ClientKey,
  ScreenSnapshot,
} from '../shared/types';

const BASE = '/herdr/api';

/** 任何接口返回 401（会话过期或设备被吊销）时派发，应用据此回到登录页。 */
export const UNAUTHORIZED_EVENT = 'herdr-web:unauthorized';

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

export function agentTargetError(e: unknown): string | null {
  if (e instanceof ApiError && e.code === 'agent_changed') return '会话已切换，请返回列表重新打开';
  if (e instanceof ApiError && e.code === 'agent_unverified') return '暂时无法确认当前 agent，请重新打开';
  return null;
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
  // 网关自己的错误都是 JSON；拿到 HTML（nginx 的离线页/错误页）才说明连不上电脑
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) throw new OfflineError(`http ${res.status}`);
  let body: { error?: string } | null;
  try {
    body = (await res.json()) as { error?: string } | null;
  } catch {
    throw new OfflineError('bad json');
  }
  if (res.status === 401) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new AuthError();
  }
  if (!res.ok) throw new ApiError(res.status, body?.error ?? 'unknown');
  return body as T;
}

const post = <T>(path: string, body: unknown = {}, agentId?: string) =>
  apiFetch<T>(path, {
    method: 'POST', body: JSON.stringify(body), headers: agentId ? { 'x-herdr-agent': agentId } : undefined,
  });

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
  chat: (paneId: string, older?: Pick<ChatCursor, 'transcriptId'> & { before: number }) =>
    apiFetch<AgentPage>(`${pane(paneId)}/chat${older ? `?before=${older.before}&transcriptId=${encodeURIComponent(older.transcriptId)}` : ''}`),
  screen: (paneId: string) => apiFetch<ScreenSnapshot>(`${pane(paneId)}/screen`),
  prompt: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/prompt`, { text }, agentId),
  keys: (paneId: string, keys: ClientKey[], agentId: string, dialog?: { title: string; detail: string }) =>
    post<Ok>(`${pane(paneId)}/keys`, dialog ? { keys, dialog } : { keys }, agentId),
  text: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/text`, { text }, agentId),
  reject: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/reject`, { text }, agentId),
  enrollOptions: (code: string, deviceName: string) =>
    post<{ options: unknown }>('/auth/enroll/options', { code, deviceName }),
  enrollVerify: (code: string, response: unknown) => post<Ok>('/auth/enroll/verify', { code, response }),
  loginOptions: () => post<{ challengeId: string; options: unknown }>('/auth/login/options'),
  loginVerify: (challengeId: string, response: unknown) => post<Ok>('/auth/login/verify', { challengeId, response }),
  logout: () => post<Ok>('/auth/logout'),
};
