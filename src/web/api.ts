import type {
  AgentsSnapshot,
  AgentPage,
  ChatCursor,
  ClientKey,
  CreatedWorkspace,
  DirListing,
  LaunchKind,
  LaunchOptions,
  ScreenSnapshot,
  SessionList,
  StartResponse,
  WorkspaceLaunchInfo,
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
    readonly detail?: string,
  ) {
    super(`${status} ${code}`);
    this.name = 'ApiError';
  }
}

export function isStaleAgentError(e: unknown): boolean {
  return e instanceof ApiError && (e.code === 'agent_changed' || e.code === 'agent_unverified');
}

export function agentTargetError(e: unknown): string | null {
  if (e instanceof OfflineError || (e instanceof ApiError && e.code === 'agent_outcome_unknown')) return '操作结果未确认，请先查看终端';
  if (e instanceof ApiError && e.code === 'agent_reject_partial') return '已拒绝，补充消息未发送';
  if (e instanceof ApiError && e.code === 'agent_reject_followup_unknown') return '已拒绝，补充消息的发送结果未确认';
  if (e instanceof ApiError && e.code === 'operation_busy') return '该 agent 上一个操作仍在处理';
  if (e instanceof ApiError && e.code === 'operation_capacity') return '操作过于频繁，请稍候再试';
  if (e instanceof ApiError && e.code === 'agent_changed') return '会话已变化，请重新确认当前会话';
  if (e instanceof ApiError && e.code === 'agent_unverified') return '暂时无法确认当前 agent，请重新确认当前会话';
  if (e instanceof ApiError && e.code === 'agent_command_needs_input') return '请按 Esc 返回 Codex 输入框，再重发指令';
  return null;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method !== 'GET') headers.set('content-type', 'application/json');
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      ...init, headers, credentials: 'same-origin', signal: init.signal ?? AbortSignal.timeout(init.method === 'POST' ? 30_000 : 12_000),
    });
  } catch {
    throw new OfflineError('network');
  }
  // 网关自己的错误都是 JSON；拿到 HTML（nginx 的离线页/错误页）才说明连不上电脑
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) throw new OfflineError(`http ${res.status}`);
  let body: { error?: string; detail?: string } | null;
  try {
    body = (await res.json()) as { error?: string; detail?: string } | null;
  } catch {
    throw new OfflineError('bad json');
  }
  if (res.status === 401) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new AuthError();
  }
  if (!res.ok) throw new ApiError(res.status, body?.error ?? 'unknown', typeof body?.detail === 'string' ? body.detail : undefined);
  return body as T;
}

export const POST_RETRY_DELAY_MS = 350;

const post = async <T>(path: string, body: unknown = {}, agentId?: string): Promise<T> => {
  const headers = agentId ? { 'x-herdr-agent': agentId, 'x-herdr-operation': crypto.randomUUID() } : undefined;
  const request = { method: 'POST', body: JSON.stringify(body), headers };
  try {
    return await apiFetch<T>(path, request);
  } catch (err) {
    if (!agentId || !(err instanceof OfflineError)) throw err;
    await new Promise((resolve) => setTimeout(resolve, POST_RETRY_DELAY_MS));
    // One transport retry reuses the operation ID so the gateway can return its recorded result.
    return apiFetch<T>(path, request);
  }
};

/** 新建类写操作：总是带操作 ID；启动 agent 可能要几十秒，超时放宽到 70 秒；断网时用同一个 ID 重试一次。 */
const launchPost = async <T>(path: string, body: unknown): Promise<T> => {
  const request = { method: 'POST', body: JSON.stringify(body), headers: { 'x-herdr-operation': crypto.randomUUID() } };
  const send = () => apiFetch<T>(path, { ...request, signal: AbortSignal.timeout(70_000) });
  try {
    return await send();
  } catch (err) {
    if (!(err instanceof OfflineError)) throw err;
    await new Promise((resolve) => setTimeout(resolve, POST_RETRY_DELAY_MS));
    return send();
  }
};

const LAUNCH_ERRORS: Record<string, string> = {
  workspace_not_found: '这个工作区已经关闭',
  agent_unavailable: '电脑上没有检测到这个 agent',
  session_not_found: '找不到这个会话，可能已被删除',
  session_dir_missing: '这个会话的目录已经不存在，无法恢复',
  dir_not_found: '目录不存在',
  not_a_directory: '这不是一个目录',
  bad_path: '目录路径不正确',
  launch_outcome_unknown: '启动结果未确认，请回首页看看是否已经建好',
  agent_outcome_unknown: '启动结果未确认，请回首页看看是否已经建好',
  operation_busy: '这个工作区正在新建，请稍候',
  operation_capacity: '操作过于频繁，请稍候再试',
  herdr_unavailable: 'herdr 没有响应，请稍后再试',
  bad_request: '填写的内容有误',
};

const LAUNCH_DETAILS: Record<string, string> = {
  timeout: 'agent 没有在规定时间内就绪',
  exited: 'agent 启动后马上退出了',
  not_ready: 'agent 没有准备好接收输入',
};

/** 新建工作区和 agent 时的错误说明。 */
export function launchErrorText(e: unknown): string {
  if (e instanceof OfflineError) return '电脑离线，请稍后再试';
  if (e instanceof ApiError) {
    if (e.code === 'launch_failed') return e.detail ? `启动失败：${LAUNCH_DETAILS[e.detail] ?? e.detail}` : '启动失败';
    if (LAUNCH_ERRORS[e.code]) return LAUNCH_ERRORS[e.code]!;
  }
  return '出错了，请重试';
}

const pane = (id: string) => `/agents/${encodeURIComponent(id)}`;
const launch = '/launch';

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
  screen: (paneId: string, viewport = false) => apiFetch<ScreenSnapshot>(`${pane(paneId)}/screen${viewport ? '?view=visible' : ''}`),
  prompt: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/prompt`, { text }, agentId),
  keys: (paneId: string, keys: ClientKey[], agentId: string, dialog?: { title: string; detail: string }) =>
    post<Ok>(`${pane(paneId)}/keys`, dialog ? { keys, dialog } : { keys }, agentId),
  text: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/text`, { text }, agentId),
  reject: (paneId: string, text: string, agentId: string, dialog?: { title: string; detail: string }) =>
    post<Ok>(`${pane(paneId)}/reject`, { text, dialog }, agentId),
  enrollOptions: (code: string, deviceName: string) =>
    post<{ options: unknown; challengeId: string }>('/auth/enroll/options', { code, deviceName }),
  enrollVerify: (code: string, challengeId: string, response: unknown) => post<Ok>('/auth/enroll/verify', { code, challengeId, response }),
  loginOptions: () => post<{ challengeId: string; options: unknown }>('/auth/login/options'),
  loginVerify: (challengeId: string, response: unknown) => post<Ok>('/auth/login/verify', { challengeId, response }),
  logout: () => post<Ok>('/auth/logout'),
  launchOptions: () => apiFetch<LaunchOptions>(`${launch}/options`),
  dirs: (path?: string) => apiFetch<DirListing>(`${launch}/dirs${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`),
  workspaceLaunch: (workspaceId: string) => apiFetch<WorkspaceLaunchInfo>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}`),
  sessions: (workspaceId: string, q?: string) =>
    apiFetch<SessionList>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}/sessions${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  sessionDetail: (token: string) => apiFetch<{ lastMessage: string }>(`${launch}/sessions/${encodeURIComponent(token)}`),
  createWorkspace: (cwd: string, label: string) => launchPost<CreatedWorkspace>(`${launch}/workspaces`, { cwd, label }),
  startAgent: (workspaceId: string, body: { kind: LaunchKind; cwd?: string; session?: string; firstMessage?: string; rootPaneId?: string }) =>
    launchPost<StartResponse>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}/agents`, body),
};
