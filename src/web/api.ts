import { language, t, type MessageKey } from './locale';
import type {
  AgentsSnapshot,
  AgentPage,
  ChangesResponse,
  UncommittedResponse,
  ChatCursor,
  ClientKey,
  CreatedWorkspace,
  DirListing,
  DialogInput,
  QuestionAction,
  LaunchKind,
  LaunchOptions,
  ModelInfo,
  ModelSwitched,
  PromptsResponse,
  ScreenSnapshot,
  SessionList,
  SideQuestions,
  StartResponse,
  ToolDetails,
  UsageSnapshot,
  WorkspaceLaunchInfo,
} from '../shared/types';

const BASE = '/herdr/api';
const compactHeaders = { 'x-herdr-compact': '1' };
/** 没有窗格或工作区 ID 的请求（选目录、上传、新建工作区）用这个请求头指明远程机器；本机不带。 */
const MACHINE_HEADER = 'x-herdr-machine';
const at = (machine?: string | null): Record<string, string> => (machine ? { [MACHINE_HEADER]: machine } : {});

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

const SIDE_ERRORS: Record<string, MessageKey> = {
  side_answering: 'sideStillAnswering',
  side_main_draft: 'sideMainDraft',
  side_draft: 'sideDraft',
  side_focus: 'sideFocus',
  side_question_unknown: 'sideQuestionUnknown',
};

export function agentTargetError(e: unknown): string | null {
  if (e instanceof OfflineError || (e instanceof ApiError && e.code === 'agent_outcome_unknown')) return t('outcomeUnknown');
  if (e instanceof ApiError && e.code === 'agent_reject_partial') return t('rejectPartial');
  if (e instanceof ApiError && e.code === 'agent_reject_followup_unknown') return t('rejectUnknown');
  if (e instanceof ApiError && e.code === 'operation_busy') return t('operationBusy');
  if (e instanceof ApiError && e.code === 'operation_capacity') return t('operationCapacity');
  if (e instanceof ApiError && (e.code === 'machine_unavailable' || e.code === 'machine_unknown')) return t('machineUnavailable');
  if (e instanceof ApiError && e.code === 'agent_changed') return t('agentChanged');
  if (e instanceof ApiError && e.code === 'agent_unverified') return t('agentUnverified');
  if (e instanceof ApiError && e.code === 'agent_command_needs_input') return t('codexExit');
  if (e instanceof ApiError && e.code === 'model_rejected') return t('modelRejected');
  if (e instanceof ApiError && e.code === 'effort_rejected') return t('effortRejected');
  if (e instanceof ApiError && Object.hasOwn(SIDE_ERRORS, e.code)) return t(SIDE_ERRORS[e.code]!);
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

export interface UploadOptions {
  name: string;
  kind: 'image' | 'file';
  onProgress(fraction: number): void;
  signal: AbortSignal;
  /** 附件要发给远程机器上的 agent 时，存到那台机器上。 */
  machine?: string | null;
}

export interface Uploaded {
  id: string;
  name: string;
}

function safeUploadHeaderName(name: string, kind: 'image' | 'file'): string {
  const fallback = kind === 'image' ? 'image.jpg' : 'file';
  const base = name || fallback;
  const wellFormed = base.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  return encodeURIComponent([...wellFormed].slice(0, 200).join('') || fallback);
}

/**
 * 上传附件。用 XHR 是因为 fetch 拿不到上传进度；错误和 apiFetch 一致：401 回登录页，连不上电脑是 OfflineError。
 * 浏览器按文件大小自动带上 Content-Length，网关据此在收数据之前就能拒绝过大的文件。
 */
export function uploadAttachment(blob: Blob, opts: UploadOptions): Promise<Uploaded> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE}/uploads?kind=${opts.kind}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    // 文件名放在请求头里：服务器的 nginx 日志只记请求行
    xhr.setRequestHeader('x-herdr-upload-name', safeUploadHeaderName(opts.name, opts.kind));
    if (opts.machine) xhr.setRequestHeader(MACHINE_HEADER, opts.machine);
    xhr.timeout = 10 * 60_000;
    const abort = () => xhr.abort();
    opts.signal.addEventListener('abort', abort, { once: true });
    const settle = (fn: () => void) => () => {
      opts.signal.removeEventListener('abort', abort);
      fn();
    };
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress(e.loaded / e.total);
    };
    xhr.onerror = settle(() => reject(new OfflineError('network')));
    xhr.ontimeout = settle(() => reject(new OfflineError('timeout')));
    xhr.onabort = settle(() => reject(new DOMException('aborted', 'AbortError')));
    xhr.onload = settle(() => {
      let body: { error?: unknown; id?: unknown; name?: unknown } | null = null;
      if ((xhr.getResponseHeader('content-type') ?? '').includes('application/json')) {
        try { body = JSON.parse(xhr.responseText); } catch { body = null; }
      }
      if (!body) return reject(new OfflineError(`http ${xhr.status}`));
      if (xhr.status === 401) {
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        return reject(new AuthError());
      }
      if (xhr.status < 200 || xhr.status >= 300) return reject(new ApiError(xhr.status, typeof body.error === 'string' ? body.error : 'unknown'));
      if (typeof body.id !== 'string' || typeof body.name !== 'string') return reject(new OfflineError('bad json'));
      resolve({ id: body.id, name: body.name });
    });
    xhr.send(blob);
  });
}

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
const launchPost = async <T>(path: string, body: unknown, machine?: string | null): Promise<T> => {
  const request = { method: 'POST', body: JSON.stringify(body), headers: { 'x-herdr-operation': crypto.randomUUID(), ...at(machine) } };
  const send = () => apiFetch<T>(path, { ...request, signal: AbortSignal.timeout(70_000) });
  try {
    return await send();
  } catch (err) {
    if (!(err instanceof OfflineError)) throw err;
    await new Promise((resolve) => setTimeout(resolve, POST_RETRY_DELAY_MS));
    return send();
  }
};

const LAUNCH_ERRORS: Record<string, MessageKey> = {
  workspace_not_found: 'workspaceClosed',
  agent_unavailable: 'agentUnavailable',
  session_not_found: 'sessionMissing',
  session_dir_missing: 'sessionFolderMissing',
  dir_not_found: 'folderMissing',
  dir_unreadable: 'folderUnreadable',
  not_a_directory: 'notFolder',
  bad_path: 'invalidPath',
  launch_outcome_unknown: 'launchUnknown',
  agent_outcome_unknown: 'launchUnknown',
  operation_busy: 'workspaceBusy',
  operation_capacity: 'operationCapacity',
  herdr_unavailable: 'herdrNoResponse',
  machine_unavailable: 'machineUnavailable',
  machine_unknown: 'machineUnavailable',
  bad_request: 'badRequest',
};

const LAUNCH_DETAILS: Record<string, MessageKey> = {
  timeout: 'launchTimeout',
  exited: 'launchExited',
  not_ready: 'launchNotReady',
};

/** 新建工作区和 agent 时的错误说明。 */
export function launchErrorText(e: unknown): string {
  if (e instanceof OfflineError) return t('offlineLater');
  if (e instanceof ApiError) {
    if (e.code === 'launch_failed') {
      if (!e.detail) return t('launchFailed');
      const detail = Object.hasOwn(LAUNCH_DETAILS, e.detail) ? t(LAUNCH_DETAILS[e.detail]!) : e.detail;
      return t('launchFailedDetail', { detail });
    }
    if (Object.hasOwn(LAUNCH_ERRORS, e.code)) return t(LAUNCH_ERRORS[e.code]!);
  }
  return t('genericError');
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
  chat: (paneId: string, page?: Pick<ChatCursor, 'transcriptId'> & ({ before: number; from?: never } | { from: number; before?: never })) => {
    const query = !page
      ? ''
      : 'from' in page && page.from !== undefined
        ? `?from=${page.from}&transcriptId=${encodeURIComponent(page.transcriptId)}`
        : `?before=${page.before}&transcriptId=${encodeURIComponent(page.transcriptId)}`;
    return apiFetch<AgentPage>(`${pane(paneId)}/chat${query}`, { headers: compactHeaders });
  },
  prompts: (paneId: string) => apiFetch<PromptsResponse>(`${pane(paneId)}/prompts`),
  changes: (paneId: string) => apiFetch<ChangesResponse>(`${pane(paneId)}/changes`),
  uncommitted: (paneId: string) => apiFetch<UncommittedResponse>(`${pane(paneId)}/uncommitted`),
  switchCodexChat: (paneId: string, target: 'side' | 'main', agentId: string) =>
    post<Ok>(`${pane(paneId)}/side-chat`, { target }, agentId),
  sideQuestions: (paneId: string, agentId: string, known?: string) =>
    apiFetch<SideQuestions>(`${pane(paneId)}/side-question${known ? `?known=${encodeURIComponent(known)}` : ''}`, {
      headers: { 'x-herdr-agent': agentId }, signal: AbortSignal.timeout(20_000),
    }),
  askSide: (paneId: string, text: string, agentId: string, fresh = false) =>
    post<Ok>(`${pane(paneId)}/side-question`, fresh ? { text, fresh } : { text }, agentId),
  leaveSideQuestion: (paneId: string, agentId: string) => post<Ok>(`${pane(paneId)}/side-question`, { leave: true }, agentId),
  usage: (paneId: string, agentId: string, refresh: boolean) =>
    apiFetch<UsageSnapshot>(`${pane(paneId)}/usage${refresh ? '?refresh=1' : ''}`, {
      headers: { 'x-herdr-agent': agentId }, signal: AbortSignal.timeout(20_000),
    }),
  models: (paneId: string, agentId: string) =>
    apiFetch<ModelInfo>(`${pane(paneId)}/model`, { headers: { 'x-herdr-agent': agentId }, signal: AbortSignal.timeout(20_000) }),
  switchModel: (paneId: string, model: string, effort: string | null, agentId: string) =>
    post<ModelSwitched>(`${pane(paneId)}/model`, { model, effort }, agentId),
  tool: (paneId: string, token: string, signal: AbortSignal) =>
    apiFetch<ToolDetails>(pane(paneId) + '/tool', { headers: { 'x-herdr-tool': token }, signal }),
  message: (paneId: string, token: string, signal: AbortSignal) =>
    apiFetch<{ text: string }>(pane(paneId) + '/message', { headers: { 'x-herdr-message': token }, signal }),
  screen: (paneId: string, viewport = false, dialogOnly = false) =>
    apiFetch<ScreenSnapshot>(pane(paneId) + '/screen' + (viewport ? '?view=visible' : ''),
      dialogOnly && !viewport ? { headers: compactHeaders } : {}),
  prompt: (paneId: string, text: string, agentId: string, attachments?: string[]) =>
    post<Ok>(`${pane(paneId)}/prompt`, attachments?.length ? { text, attachments, lang: language.value } : { text }, agentId),
  upload: uploadAttachment,
  dialogInput: (paneId: string, input: DialogInput, agentId: string, frameId: string) =>
    post<Ok>(`${pane(paneId)}/dialog-input`, { ...input, frameId }, agentId),
  question: (paneId: string, id: string, action: QuestionAction, agentId: string) =>
    post<Ok>(`${pane(paneId)}/question`, { id, ...action }, agentId),
  keys: (paneId: string, keys: ClientKey[], agentId: string, dialog?: { id: string }) =>
    post<Ok>(`${pane(paneId)}/keys`, dialog ? { keys, dialog } : { keys }, agentId),
  /** 停止主对话正在做的事，即使键盘焦点在 Claude 的侧边对话里。 */
  interrupt: (paneId: string, agentId: string) => post<Ok>(`${pane(paneId)}/keys`, { keys: ['Esc'], main: true }, agentId),
  text: (paneId: string, text: string, agentId: string) => post<Ok>(`${pane(paneId)}/text`, { text }, agentId),
  reject: (paneId: string, text: string, agentId: string, dialog?: { id: string }) =>
    post<Ok>(`${pane(paneId)}/reject`, { text, dialog }, agentId),
  answer: (paneId: string, key: string, text: string, agentId: string, dialog: { id: string }) =>
    post<Ok>(`${pane(paneId)}/answer`, { key, text, dialog }, agentId),
  submit: (paneId: string, agentId: string, dialog: { id: string }, text?: string) =>
    post<Ok>(`${pane(paneId)}/submit`, text ? { dialog, text } : { dialog }, agentId),
  enrollOptions: (code: string, deviceName: string) =>
    post<{ options: unknown; challengeId: string }>('/auth/enroll/options', { code, deviceName }),
  enrollVerify: (code: string, challengeId: string, response: unknown) => post<Ok>('/auth/enroll/verify', { code, challengeId, response }),
  loginOptions: () => post<{ challengeId: string; options: unknown }>('/auth/login/options'),
  loginVerify: (challengeId: string, response: unknown) => post<Ok>('/auth/login/verify', { challengeId, response }),
  logout: () => post<Ok>('/auth/logout'),
  launchOptions: (machine?: string | null) => apiFetch<LaunchOptions>(`${launch}/options`, { headers: at(machine) }),
  dirs: (path?: string, machine?: string | null) =>
    apiFetch<DirListing>(`${launch}/dirs${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`, { headers: at(machine) }),
  workspaceLaunch: (workspaceId: string) => apiFetch<WorkspaceLaunchInfo>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}`),
  sessions: (workspaceId: string, q?: string) =>
    apiFetch<SessionList>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}/sessions${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  sessionDetail: (token: string, machine?: string | null) =>
    apiFetch<{ lastMessage: string }>(`${launch}/sessions/${encodeURIComponent(token)}`, { headers: at(machine) }),
  createWorkspace: (cwd: string, label: string, machine?: string | null) =>
    launchPost<CreatedWorkspace>(`${launch}/workspaces`, { cwd, label }, machine),
  /** 移到同一台机器的 before 前面，null 表示移到最后。 */
  moveWorkspace: (workspaceId: string, before: string | null) =>
    launchPost<Ok>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}/move`, { before }),
  startAgent: (workspaceId: string, body: { kind: LaunchKind; cwd?: string; session?: string; firstMessage?: string; rootPaneId?: string }) =>
    launchPost<StartResponse>(`${launch}/workspaces/${encodeURIComponent(workspaceId)}/agents`, body),
};
