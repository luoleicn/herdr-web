import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { CreatedWorkspace, LaunchKind, StartResult } from '../../shared/types.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { OperationError } from '../http/operations.js';
import {
  HerdrShapeError, normalizeAgents, normalizeCreated, normalizePanes, type RawPane, type RawWorkspace, type WorkspaceListResult,
} from '../herdr/types.js';

const AGENT_START_TIMEOUT_MS = 40_000;
const REPLY_MS = 5_000;

/** 新建失败。继承 OperationError，防重复记录会保存它，同一个操作重试时原样返回，不会再启动一次。 */
export class LaunchError extends OperationError {
  constructor(code: string, status: number, readonly detail?: string) {
    super(code, status);
  }
}

export interface StartRequest {
  workspaceId: string;
  kind: LaunchKind;
  /** 已经由调用方用 inspectDir 校验过的真实目录。 */
  cwd: string;
  /** 由网关生成的参数（恢复会话时的会话 ID），手机不能直接指定。 */
  args: string[];
  firstMessage: string | null;
  /** 刚新建的工作区自带的空终端；目录一致时直接用它，不再开标签页。 */
  rootPaneId: string | null;
}

type WaitResult = { agent?: { agent?: unknown; agent_status?: unknown; interactive_ready?: unknown } };

const sameDir = async (a: string, b: string) => (await realpath(a).catch(() => a)) === (await realpath(b).catch(() => b));

/**
 * 在 herdr 里新建工作区、开标签页、启动 agent。所有调用都不抢焦点。
 * herdr 的 agent.start 会立刻返回（launch_pending），等 shell 就绪后再输入命令；
 * 所以启动后用 agent.wait 等 agent 就绪，并核对窗格里确实是这种 agent。
 */
export class Launcher {
  private readonly startTimeoutMs: number;
  private readonly replyMs: number;
  private readonly name: (kind: LaunchKind) => string;

  constructor(private readonly d: {
    herdr: HerdrClient;
    startTimeoutMs?: number;
    replyMs?: number;
    name?: (kind: LaunchKind) => string;
  }) {
    this.startTimeoutMs = d.startTimeoutMs ?? AGENT_START_TIMEOUT_MS;
    this.replyMs = d.replyMs ?? REPLY_MS;
    this.name = d.name ?? ((kind) => `${kind}-${randomBytes(3).toString('hex')}`);
  }

  async panes(): Promise<RawPane[]> {
    return normalizePanes(await this.d.herdr.request<unknown>('pane.list', {}));
  }

  async workspaces(): Promise<RawWorkspace[]> {
    const ws = await this.d.herdr.request<WorkspaceListResult>('workspace.list', {});
    if (!Array.isArray(ws?.workspaces)) throw new HerdrShapeError('workspace.list: workspaces is not an array');
    return ws.workspaces;
  }

  async createWorkspace(cwd: string, label: string): Promise<CreatedWorkspace> {
    let created;
    try {
      created = normalizeCreated(await this.d.herdr.request<unknown>('workspace.create', { cwd, label, focus: false }));
    } catch (err) {
      if (err instanceof HerdrUnavailableError && err.possiblySent) throw new LaunchError('launch_outcome_unknown', 504);
      throw err;
    }
    return { workspaceId: created.workspaceId, rootPaneId: created.rootPaneId };
  }

  /** 移到 before 前面，null 表示移到最后。工作区的 ID 和电脑上的焦点都不变。 */
  async moveWorkspace(workspaceId: string, before: string | null): Promise<void> {
    const all = (await this.workspaces()).sort((a, b) => a.number - b.number);
    const target = all.find((w) => w.workspace_id === workspaceId);
    if (!target || (before !== null && !all.some((w) => w.workspace_id === before))) throw new LaunchError('workspace_not_found', 404);
    // herdr 把 worktree 显示在主仓库下面，所以移动主仓库时一起带上
    const repo = target.worktree && !target.worktree.is_linked_worktree ? target.worktree.repo_key : null;
    const ids = [workspaceId, ...all.filter((w) => repo !== null && w.worktree?.is_linked_worktree && w.worktree.repo_key === repo).map((w) => w.workspace_id)];
    const from = before === null ? all.length : all.findIndex((w) => w.workspace_id === before);
    const next = all.slice(from).find((w) => !ids.includes(w.workspace_id));
    await this.d.herdr.request<unknown>('workspace.move_block', { workspace_ids: ids, before_workspace_id: next?.workspace_id ?? null });
  }

  async startAgent(req: StartRequest): Promise<StartResult> {
    if (!(await this.workspaces()).some((w) => w.workspace_id === req.workspaceId)) throw new LaunchError('workspace_not_found', 404);
    let paneId = req.rootPaneId && await this.reusableRoot(req) ? req.rootPaneId : null;
    let openedTab: string | null = null;
    if (!paneId) {
      let tab;
      try {
        tab = normalizeCreated(await this.d.herdr.request<unknown>('tab.create', { workspace_id: req.workspaceId, cwd: req.cwd, focus: false }));
      } catch (err) {
        if (err instanceof HerdrUnavailableError && err.possiblySent) throw new LaunchError('launch_outcome_unknown', 504);
        throw err;
      }
      paneId = tab.rootPaneId;
      openedTab = tab.tabId;
    }
    const fail = async (code: string, status: number, detail?: string): Promise<never> => {
      if (openedTab) await this.d.herdr.request('tab.close', { tab_id: openedTab }).catch(() => undefined);
      throw new LaunchError(code, status, detail);
    };

    const name = this.name(req.kind);
    let state: StartResult['state'] = 'ready';
    try {
      await this.d.herdr.request('agent.start', { name, kind: req.kind, pane_id: paneId, args: req.args, timeout_ms: this.startTimeoutMs }, { timeoutMs: this.replyMs });
    } catch (err) {
      if (err instanceof HerdrError && err.code === 'agent_not_ready') state = 'blocked';
      else if (err instanceof HerdrUnavailableError && err.possiblySent) throw new LaunchError('launch_outcome_unknown', 504);
      else if (err instanceof HerdrUnavailableError) return fail('herdr_unavailable', 503);
      else return fail('launch_failed', 502, err instanceof HerdrError ? err.code : 'error');
    }

    if (state === 'ready') {
      let waited: WaitResult;
      try {
        waited = await this.d.herdr.request<WaitResult>(
          'agent.wait',
          { target: name, until: ['idle', 'done', 'blocked'], timeout_ms: this.startTimeoutMs },
          { timeoutMs: this.startTimeoutMs + this.replyMs },
        );
      } catch (err) {
        // 没收到回复时 agent 可能正在正常启动：不关标签页，让用户去看
        if (err instanceof HerdrUnavailableError) throw new LaunchError('launch_outcome_unknown', 504);
        return fail('launch_failed', 502, err instanceof HerdrError ? err.code : 'error');
      }
      const agent = waited?.agent;
      if (agent?.agent !== req.kind) return fail('launch_failed', 502, 'exited');
      if (agent.agent_status === 'blocked') state = 'blocked';
      else if (agent.interactive_ready !== true) return fail('launch_failed', 502, 'not_ready');
    }

    let firstMessage: StartResult['firstMessage'] = 'none';
    if (req.firstMessage) {
      firstMessage = 'draft';
      if (state === 'ready') {
        try {
          await this.d.herdr.request('agent.prompt', { target: paneId, text: req.firstMessage });
          firstMessage = 'sent';
        } catch {
          // 发送失败就放回输入框，由用户在对话页再发
        }
      }
    }
    return { paneId, state, firstMessage };
  }

  /** 新工作区的空终端：属于这个工作区、上面没有 agent、目录一致才复用。 */
  private async reusableRoot(req: StartRequest): Promise<boolean> {
    const pane = (await this.panes()).find((p) => p.pane_id === req.rootPaneId);
    if (!pane || pane.workspace_id !== req.workspaceId) return false;
    const agents = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
    if (agents.some((a) => a.pane_id === pane.pane_id)) return false;
    return sameDir(pane.cwd, req.cwd);
  }
}
