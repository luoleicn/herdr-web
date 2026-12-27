import { basename } from 'node:path';
import { paneOrdinal } from '../herdr/pane-order.js';
import type { AgentStatus, AgentSummary, AgentsSnapshot, Dialog, WorkspaceGroup } from '../../shared/types.js';
import type { Config } from '../config.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { HerdrShapeError, normalizeAgents, type ProcessInfoResult, type RawAgent, type SnapshotResult, type WorkspaceListResult } from '../herdr/types.js';
import { FORMATS } from '../transcripts/records.js';
import { readCardMessage, readPreview, type CardMessage } from '../transcripts/preview.js';
import { openTranscript, type OpenTranscript } from '../transcripts/file.js';
import { readOpenedTurn, type TurnState } from '../transcripts/turn.js';
import { CodexBatch, codexTitleThreadId, stripCodexThreadId } from '../transcripts/codex.js';
import { parseDialog } from '../dialog.js';
import { readVisible } from '../screen.js';
import { isRecentlyDone, observeChange, trackCompletion, type ChangeState, type CompletionState } from './completion.js';
import { isPendingReason, locateTranscript, procStartMs, type TranscriptRef } from './locate.js';
import { opaqueIdentity } from '../identity.js';

export const SUPPORTED_PROTOCOLS = [22];
const PROTOCOL_RECHECK_MS = 60_000;
const REF_TTL_MS = 30_000;
const AGY_LOG_PENDING_MS = 1500;
const PREVIEW_MAX = 120;
const READY_CACHE_MS = 10_000;
const SUMMARY_CONCURRENCY = 4;
const MAX_PANES = 256;
type ProcessOwner = { pid: number | null; started: number | null };
type SortMeta = { blockedAt: number | null; completedAt: number | null; startedAt: number | null };
export interface SessionScope {
  scopeKey: string;
  agent: string;
  path: string | null;
}
type StoredScope = SessionScope & { terminalId: string | null; session: string };

/** 一个窗格在两次轮询之间记住的全部内容。窗格关闭后整份丢掉。 */
interface PaneState {
  ref?: { key: string; ref: TranscriptRef; at: number };
  /** 定位请求的序号：较早的请求晚到时不覆盖新结果。 */
  refSeq: number;
  preview?: { key: string; value: CardMessage };
  change?: ChangeState;
  completion?: CompletionState;
  scope?: StoredScope;
  /** 运行中的这一轮读到哪了；不再运行就丢掉。 */
  turn?: { path: string; state: TurnState };
}

/** agent 自己的会话标识。Codex 的 Hook 上报可能落到别的窗格，只认标题里的线程 ID。 */
function sessionKey(a: RawAgent): string {
  return JSON.stringify(a.agent === 'codex'
    ? codexTitleThreadId(a.terminal_title_stripped)
    : [a.agent_session?.kind ?? null, a.agent_session?.value ?? null]);
}

export type DialogParser = (screen: string) => Dialog | null;

export interface AgentServiceDeps {
  herdr: HerdrClient;
  config: Config;
  now?: () => number;
  dialogParser?: DialogParser;
  procStart?: (pid: number) => Promise<number | null>;
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  return clip(lines.at(-1) ?? '');
}

function firstNonEmptyLine(text: string): string {
  return clip(text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '');
}

function clip(s: string): string {
  return s.length > PREVIEW_MAX ? `${s.slice(0, PREVIEW_MAX)}…` : s;
}

export class AgentService {
  private protocolOk: boolean | null = null;
  private protocolCheckedAt = 0;
  private lastListAt: number | null = null;
  private refsGeneration = 0;
  private readonly panes = new Map<string, PaneState>();
  private ready: { ok: boolean; at: number } | null = null;
  private readyProbe: Promise<boolean> | null = null;
  private listing: Promise<AgentsSnapshot> | null = null;
  private readonly now: () => number;
  private readonly dialogParser: DialogParser;

  constructor(private readonly d: AgentServiceDeps) {
    this.now = d.now ?? Date.now;
    this.dialogParser = d.dialogParser ?? parseDialog;
  }

  private pane(paneId: string): PaneState {
    const known = this.panes.get(paneId);
    if (known) return known;
    if (this.panes.size >= MAX_PANES) this.panes.delete(this.panes.keys().next().value!);
    const created: PaneState = { refSeq: 0 };
    this.panes.set(paneId, created);
    return created;
  }

  readiness(): Promise<boolean> {
    if (this.ready && this.now() - this.ready.at < READY_CACHE_MS) return Promise.resolve(this.ready.ok);
    if (this.listing) return this.listing.then((s) => s.herdr === 'ok');
    this.readyProbe ??= this.d.herdr.request<SnapshotResult>('session.snapshot', {}, { timeoutMs: 1500 })
      .then((s) => SUPPORTED_PROTOCOLS.includes(s?.snapshot?.protocol), () => false)
      .then((ok) => {
        this.ready = { ok, at: this.now() };
        return ok;
      })
      .finally(() => { this.readyProbe = null; });
    return this.readyProbe;
  }

  list(): Promise<AgentsSnapshot> {
    this.listing ??= this.readList().then((snapshot) => {
      this.ready = { ok: snapshot.herdr === 'ok', at: this.now() };
      return snapshot;
    }).finally(() => { this.listing = null; });
    return this.listing;
  }

  private async readList(): Promise<AgentsSnapshot> {
    const displayName = this.d.config.displayName;
    try {
      if (this.protocolOk === null || this.now() - this.protocolCheckedAt >= PROTOCOL_RECHECK_MS) {
        const s = await this.d.herdr.request<SnapshotResult>('session.snapshot', {});
        this.protocolOk = SUPPORTED_PROTOCOLS.includes(s?.snapshot?.protocol);
        this.protocolCheckedAt = this.now();
        // herdr 可能已重启或升级：pane id 会复用，缓存一并作废
        // 这一轮读到的位置不用作废：沿用前会核对对话记录的路径和文件身份
        this.refsGeneration++;
        for (const pane of this.panes.values()) pane.ref = pane.preview = undefined;
      }
      if (!this.protocolOk) return { herdr: 'incompatible', displayName, groups: [] };

      const [ws, al] = await Promise.all([
        this.d.herdr.request<WorkspaceListResult>('workspace.list', {}),
        this.d.herdr.request<unknown>('agent.list', {}),
      ]);
      if (!Array.isArray(ws?.workspaces)) throw new HerdrShapeError('workspace.list: workspaces is not an array');
      const agents = normalizeAgents(al);
      const liveIds = new Set(agents.map((a) => a.pane_id));
      for (const id of this.panes.keys()) if (!liveIds.has(id)) this.panes.delete(id);
      const pollGap = this.lastListAt === null ? null : Math.max(0, this.now() - this.lastListAt);
      const summaries: AgentSummary[] = [];
      const meta = new Map<string, SortMeta>();
      for (const { panes, codexBatch } of this.batches(agents)) {
        const batch = await Promise.allSettled(panes.map((a) => this.summarize(a, pollGap, codexBatch)));
        for (const item of batch) {
          if (item.status === 'rejected') throw item.reason;
          summaries.push(item.value.summary);
          meta.set(item.value.summary.paneId, item.value.meta);
        }
      }
      this.lastListAt = this.now();
      const groups: WorkspaceGroup[] = [...ws.workspaces]
        .sort((a, b) => a.number - b.number)
        .map((w) => ({
          workspaceId: w.workspace_id,
          label: w.label,
          agents: summaries.filter((s) => s.workspaceId === w.workspace_id)
            .sort((a, b) => compareAgents(a, b, (id) => meta.get(id))),
        }));
      return { herdr: 'ok', displayName, groups };
    } catch (e) {
      if (e instanceof HerdrUnavailableError || e instanceof HerdrError) {
        this.protocolOk = null;
        return { herdr: 'unavailable', displayName, groups: [] };
      }
      if (e instanceof HerdrShapeError) {
        // 返回结构和预期不符：多半是 herdr 版本变了
        this.protocolOk = null;
        return { herdr: 'incompatible', displayName, groups: [] };
      }
      throw e;
    }
  }

  /** 实时查询 pane 上当前的 agent（不定位对话记录）；pane 上没有 agent 时为 null。 */
  async getRaw(paneId: string): Promise<RawAgent | null> {
    const agents = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
    return agents.find((a) => a.pane_id === paneId) ?? null;
  }

  async identity(raw: RawAgent, dialogOnly = false): Promise<string | null> {
    const owner = await this.processOwner(raw);
    // Codex 的标识要和打开页面时（resolve）用同一份对话记录
    const ref = raw.agent === 'codex' ? await this.ref(raw) : undefined;
    if (ref?.format === null && ref.reason === 'codexReview' && !dialogOnly) return null;
    return this.agentIdentity(raw, owner, ref);
  }

  /**
   * 「你正在看的那个 agent 和那份对话」的标识。Codex 用解析出的对话记录路径，而不是终端标题：
   * 会话被命名或改名时记录不变、标识不变；/new、/resume 换了对话时记录变了、标识随之改变。
   */
  private agentIdentity(raw: RawAgent, { pid, started }: ProcessOwner, ref?: TranscriptRef): string | null {
    if (ref?.format === null && ref.reason === 'codexReview') {
      if (raw.agent_status !== 'blocked' || started === null) return null;
      return opaqueIdentity('review-dialog', [raw.pane_id, raw.terminal_id, pid, started, codexTitleThreadId(raw.terminal_title_stripped)]);
    }
    const native = raw.agent_session;
    // Codex 的 Hook 上报可能落到别的窗格，不参与 Codex 的标识；确认不了对话时仍按进程签发，终端照常可写
    const session = raw.agent !== 'codex' && native?.agent === raw.agent && native.value ? [native.kind, native.value] : null;
    if (!session && started === null) return null;
    const transcript = raw.agent === 'codex' && ref?.format ? ref.path : null;
    return opaqueIdentity('agent', [raw.pane_id, raw.terminal_id, raw.agent, session, pid, started, transcript]);
  }

  private async processOwner(raw: RawAgent): Promise<ProcessOwner> {
    const info = (await this.d.herdr.request<ProcessInfoResult>('pane.process_info', { pane_id: raw.pane_id })
      .catch(() => null))?.process_info;
    const agent = info?.foreground_processes?.find((p) => p.name === raw.agent);
    const group = info?.foreground_process_group_id;
    const pid = agent?.pid ?? (group && group !== info?.shell_pid ? group : null);
    const started = pid ? await (this.d.procStart ?? procStartMs)(pid) : null;
    return { pid, started };
  }

  /** 实时查询一个 pane 当前的 agent（不存在或没有 agent 时为 null）。 */
  async resolve(paneId: string, includeIdentity = false): Promise<{ raw: RawAgent; transcript: TranscriptRef; agentId: string | null } | null> {
    const agents = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
    const raw = agents.find((a) => a.pane_id === paneId);
    if (!raw) return null;
    const owner = includeIdentity ? await this.processOwner(raw) : undefined;
    const transcript = await this.ref(raw);
    this.scopeOf(raw, transcript);
    return { raw, transcript, agentId: includeIdentity && owner ? this.agentIdentity(raw, owner, transcript) : null };
  }

  /**
   * 正在运行的对话：对话记录真实路径 → 窗格 ID；以及定位不到对话的 Claude/Codex 窗格
   * （例如没装钩子、同目录有多个 Codex），恢复会话前用来避免同一个会话开两次。
   */
  async liveTranscripts(): Promise<{ running: Map<string, string>; unconfirmed: Array<{ paneId: string; kind: string; cwd: string }> }> {
    const agents = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
    const running = new Map<string, string>();
    const unconfirmed: Array<{ paneId: string; kind: string; cwd: string }> = [];
    for (const { panes, codexBatch } of this.batches(agents)) {
      const refs = await Promise.all(panes.map((a) => this.ref(a, codexBatch)));
      panes.forEach((a, j) => {
        const ref = refs[j]!;
        if (ref.format) {
          running.set(ref.path, a.pane_id);
          if (ref.sideParentPath && !running.has(ref.sideParentPath)) running.set(ref.sideParentPath, a.pane_id);
        } else if (a.agent === 'claude' || a.agent === 'codex') unconfirmed.push({ paneId: a.pane_id, kind: a.agent, cwd: a.cwd });
      });
    }
    return { running, unconfirmed };
  }

  cachedTranscript(paneId: string): TranscriptRef | undefined {
    return this.panes.get(paneId)?.ref?.ref;
  }

  async isReview(raw: RawAgent): Promise<boolean> {
    if (raw.agent !== 'codex' || !codexTitleThreadId(raw.terminal_title_stripped)) return false;
    const ref = await this.ref(raw);
    return !ref.format && ref.reason === 'codexReview';
  }

  /** 返回窗格当前会话作用域（同步零 RPC，用于队列隔离与会话切换检测）。 */
  sessionScope(paneId: string): SessionScope | null {
    const s = this.panes.get(paneId)?.scope;
    return s ? { scopeKey: s.scopeKey, agent: s.agent, path: s.path } : null;
  }

  /** 根据已知 raw 与可选已解析的对话引用计算并缓存会话作用域（同步零 RPC）。 */
  scopeOf(a: RawAgent, ref?: TranscriptRef): SessionScope {
    const resolved = ref ?? this.cachedTranscript(a.pane_id);
    const terminalId = a.terminal_id ?? null;
    const session = sessionKey(a);
    const pane = this.pane(a.pane_id);
    const rawPath = resolved?.format ? resolved.path : null;
    const pending = resolved !== undefined && resolved.format === null && isPendingReason(resolved.reason);
    const prev = pane.scope;
    const sameBase = prev !== undefined && prev.terminalId === terminalId && prev.agent === a.agent && prev.session === session;
    const path = rawPath === null && (resolved === undefined || pending) && sameBase ? prev.path : rawPath;
    const scopeKey = JSON.stringify([terminalId, a.agent, session, path]);
    pane.scope = { scopeKey, agent: a.agent, path, terminalId, session };
    return { scopeKey, agent: a.agent, path };
  }

  private async summarize(a: RawAgent, pollGap: number | null, codexBatch: CodexBatch): Promise<{ summary: AgentSummary; meta: SortMeta }> {
    const ref = await this.ref(a, codexBatch);
    const review = !ref.format && ref.reason === 'codexReview';
    this.scopeOf(a, ref);
    const pane = this.pane(a.pane_id);
    const observed = pane.change = observeChange(pane.change, a, this.now());
    // 已观测到进入等待的时刻时，卡片只需读取确认框。
    const opened = ref.format && observed.blockedAt === null ? await openTranscript(ref).catch(() => null) : null;
    let turn: TurnState | null = null;
    let preview: CardMessage;
    try {
      if (a.agent_status === 'working' && ref.format && opened) {
        const cached = pane.turn;
        turn = await readOpenedTurn(opened, FORMATS[ref.format], cached?.path === ref.path ? cached.state : undefined)
          .catch(() => null);
        if (turn) pane.turn = { path: ref.path, state: turn };
      }
      preview = review ? { text: '', at: null, isReply: false } : turn
        ? { text: turn.action ?? '', at: turn.startedAt, isReply: false }
        : await this.preview(a, ref, opened);
    } finally {
      await opened?.file.close();
    }
    // 等你确认时这一轮还没结束：留着读到的位置，回到运行中接着数
    if (!turn && a.agent_status !== 'blocked') pane.turn = undefined;
    const now = this.now();
    const messageAt = preview.at !== null && preview.at > 0 && preview.at <= now ? preview.at : null;
    const { state, completedAt } = trackCompletion(pane.completion, {
      raw: a, session: sessionKey(a), ref, replyAt: preview.isReply ? messageAt : null, pollGap, now,
    });
    pane.completion = state;
    const lastActivityAt = observed.blockedAt ?? messageAt ?? completedAt ??
      (!ref.format || a.agent_status === 'working' ? observed.at : null);
    const summary: AgentSummary = {
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      kind: a.agent,
      // Codex 标题里的线程 ID 只留在工作站
      title: review ? (basename(a.cwd) || 'Codex') :
        (a.agent === 'codex' ? stripCodexThreadId(a.terminal_title_stripped ?? '') : a.terminal_title_stripped ?? '').trim() || a.agent,
      cwd: a.cwd,
      cwdName: basename(a.cwd) || a.cwd,
      status: a.agent_status,
      preview: preview.text,
      lastActivityAt,
      recentlyDone: isRecentlyDone(completedAt, now),
      chatMode: ref.format ? 'chat' : 'terminal',
      ...(review ? { codexThread: 'review' } : ref.format && ref.sideParentPath ? { codexThread: 'side' } : {}),
      ...(turn ? { turn: { steps: turn.steps, startedAt: turn.startedAt ?? observed.at } } : {}),
    };
    return {
      summary,
      meta: { blockedAt: observed.blockedAt, completedAt, startedAt: observed.at },
    };
  }

  /** SQLite 批次与文件读取并发分开限制。只计划需要重新定位的 Codex 窗格。 */
  private *batches(agents: RawAgent[]) {
    for (let offset = 0; offset < agents.length; offset += MAX_PANES) {
      const group = agents.slice(offset, offset + MAX_PANES);
      const prefixes = new Set<string>();
      const dirs = new Set<string>();
      for (const a of group) {
        if (a.agent !== 'codex') continue;
        const { cached, titleId } = this.refInfo(a);
        if (cached) continue;
        if (titleId) prefixes.add(titleId);
        else dirs.add(a.cwd);
      }
      const codexBatch = new CodexBatch(prefixes, dirs);
      for (let i = 0; i < group.length; i += SUMMARY_CONCURRENCY) {
        yield { panes: group.slice(i, i + SUMMARY_CONCURRENCY), codexBatch };
      }
    }
  }

  private refInfo(a: RawAgent) {
    // Codex 按标题里的线程 ID 定位，换线程时 ID 变了就立即重新定位；没有 ID 的旧窗格按屏幕比对，herdr 的 revision 变了再比
    const titleId = a.agent === 'codex' ? codexTitleThreadId(a.terminal_title_stripped) : null;
    const legacy = a.agent === 'codex' && !titleId ? a.revision : null;
    const session = a.agent === 'codex' ? null : [a.agent_session?.kind, a.agent_session?.value];
    const key = JSON.stringify([a.terminal_id, a.agent, session, a.cwd, titleId, legacy]);
    const cached = this.panes.get(a.pane_id)?.ref;
    const pendingRef = cached?.ref.format === null && isPendingReason(cached.ref.reason);
    const ttl = pendingRef ? AGY_LOG_PENDING_MS : REF_TTL_MS;
    const valid = cached && cached.key === key && (cached.ref.format === 'claude' || this.now() - cached.at < ttl);
    return { key, titleId, cached: valid ? cached.ref : undefined };
  }

  private async ref(a: RawAgent, codexBatch?: CodexBatch): Promise<TranscriptRef> {
    const { key, cached } = this.refInfo(a);
    if (cached) return cached;
    const gen = this.refsGeneration;
    const pane = this.pane(a.pane_id);
    const seq = ++pane.refSeq;
    const ref = await locateTranscript(a, { herdr: this.d.herdr, config: this.d.config, codexBatch });
    if (gen === this.refsGeneration && pane.refSeq === seq) pane.ref = { key, ref, at: this.now() };
    return ref;
  }

  private async preview(a: RawAgent, ref: TranscriptRef, opened: OpenTranscript | null): Promise<CardMessage> {
    const blocked = a.agent_status === 'blocked';
    const key = JSON.stringify([
      a.agent_status,
      blocked || !ref.format ? [a.terminal_id, a.revision, ref.format && ref.path] : null,
      opened ? [opened.transcriptId, opened.size, opened.mtimeMs] : null,
    ]);
    const pane = this.pane(a.pane_id);
    if (pane.preview?.key === key) return pane.preview.value;
    let value: CardMessage = { text: '', at: null, isReply: false };
    try {
      if (blocked) {
        const screen = await readVisible(this.d.herdr, a.pane_id);
        const dialog = this.dialogParser(screen);
        value.text = dialog ? firstNonEmptyLine(dialog.detail) || clip(dialog.title) : lastNonEmptyLine(screen);
      } else if (!ref.format) {
        value.text = lastNonEmptyLine(await readVisible(this.d.herdr, a.pane_id));
      }
      if (ref.format && opened) {
        if (a.agent_status === 'working') {
          value.text = (await readPreview(opened, FORMATS[ref.format], true)) ?? '';
        } else {
          const message = await readCardMessage(opened, { paneId: a.pane_id, cwd: a.cwd, format: ref.format });
          if (blocked) value.at = message?.at ?? null;
          else if (message) value = message;
        }
      }
    } catch (e) {
      if (e instanceof HerdrUnavailableError) throw e;
      // 对话文件暂时不可读时仍显示已读到的确认框，下次轮询重试。
      return value;
    }
    pane.preview = { key, value };
    return value;
  }
}

const RANK: Record<AgentStatus, number> = { blocked: 0, working: 2, done: 3, idle: 3, unknown: 4 };

function tier(s: AgentSummary): number {
  return s.recentlyDone && s.status !== 'blocked' ? 1 : RANK[s.status];
}

function sortTimestamp(s: AgentSummary, meta: SortMeta | undefined): number | null {
  if (s.status === 'blocked') return meta?.blockedAt ?? s.lastActivityAt;
  if (s.recentlyDone) return meta?.completedAt ?? s.lastActivityAt;
  if (s.status === 'working') return s.turn?.startedAt ?? meta?.startedAt ?? null;
  return s.lastActivityAt;
}

/**
 * 先按 5 级优先级（等待确认、刚完成、运行中、已完成/空闲、状态未知），同级内时间新的在前：
 * 等待确认按进入等待时间（冷启动回退最后活动时间），刚完成按完成时间，运行中按本轮开始时间，其余按最后活动时间。
 * 时间未知的排在后面，时间相同时按窗格创建顺序。
 */
function compareAgents(a: AgentSummary, b: AgentSummary, metaOf: (paneId: string) => SortMeta | undefined): number {
  const byTier = tier(a) - tier(b);
  if (byTier !== 0) return byTier;
  const ta = sortTimestamp(a, metaOf(a.paneId));
  const tb = sortTimestamp(b, metaOf(b.paneId));
  if (ta !== tb) {
    if (ta === null) return 1;
    if (tb === null) return -1;
    return tb - ta;
  }
  return paneOrdinal(a.paneId) - paneOrdinal(b.paneId);
}
