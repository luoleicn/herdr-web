import { basename } from 'node:path';
import { paneOrdinal } from '../herdr/pane-order.js';
import type { AgentStatus, AgentSummary, AgentsSnapshot, Dialog, WorkspaceGroup } from '../../shared/types.js';
import type { Config } from '../config.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { HerdrShapeError, normalizeAgents, type ProcessInfoResult, type RawAgent, type SnapshotResult, type WorkspaceListResult } from '../herdr/types.js';
import { FORMATS } from '../transcripts/records.js';
import { readPreview } from '../transcripts/preview.js';
import { openTranscript, type OpenTranscript } from '../transcripts/file.js';
import { readOpenedTurn, type TurnState } from '../transcripts/turn.js';
import { codexTitleThreadId, stripCodexThreadId } from '../transcripts/codex.js';
import { parseDialog } from '../dialog.js';
import { readVisible } from '../screen.js';
import { isPendingReason, locateTranscript, procStartMs, type TranscriptRef } from './locate.js';
import type { SeenStore } from './seen.js';
import { opaqueIdentity } from '../identity.js';

export const SUPPORTED_PROTOCOLS = [22];
const PROTOCOL_RECHECK_MS = 60_000;
const REF_TTL_MS = 30_000;
const AGY_LOG_PENDING_MS = 1500;
const PREVIEW_MAX = 120;
const READY_CACHE_MS = 10_000;
const SUMMARY_CONCURRENCY = 4;
type ProcessOwner = { pid: number | null; started: number | null };

export type DialogParser = (screen: string) => Dialog | null;

export interface AgentServiceDeps {
  herdr: HerdrClient;
  config: Config;
  seen: SeenStore;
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
  private readonly refs = new Map<string, { key: string; ref: TranscriptRef; at: number }>();
  private readonly previews = new Map<string, { key: string; text: string }>();
  private readonly changes = new Map<string, { seq: number; at: number | null }>();
  private readonly completions = new Map<string, { seq: number; terminalId?: string }>();
  /** 运行中的窗格这一轮读到哪了；不再运行就丢掉。 */
  private readonly turns = new Map<string, { path: string; state: TurnState }>();
  private ready: { ok: boolean; at: number } | null = null;
  private readyProbe: Promise<boolean> | null = null;
  private listing: Promise<AgentsSnapshot> | null = null;
  private readonly now: () => number;
  private readonly dialogParser: DialogParser;

  constructor(private readonly d: AgentServiceDeps) {
    this.now = d.now ?? Date.now;
    this.dialogParser = d.dialogParser ?? parseDialog;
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
        this.refs.clear();
        this.previews.clear();
      }
      if (!this.protocolOk) return { herdr: 'incompatible', displayName, groups: [] };

      const [ws, al] = await Promise.all([
        this.d.herdr.request<WorkspaceListResult>('workspace.list', {}),
        this.d.herdr.request<unknown>('agent.list', {}),
      ]);
      if (!Array.isArray(ws?.workspaces)) throw new HerdrShapeError('workspace.list: workspaces is not an array');
      const agents = normalizeAgents(al);
      const liveIds = new Set(agents.map((a) => a.pane_id));
      for (const cache of [this.refs, this.previews, this.changes, this.completions, this.turns]) {
        for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id);
      }
      const summaries: AgentSummary[] = [];
      for (let i = 0; i < agents.length; i += SUMMARY_CONCURRENCY) {
        const batch = await Promise.allSettled(agents.slice(i, i + SUMMARY_CONCURRENCY).map((a) => this.summarize(a)));
        for (const item of batch) {
          if (item.status === 'rejected') throw item.reason;
          summaries.push(item.value);
        }
      }
      const groups: WorkspaceGroup[] = [...ws.workspaces]
        .sort((a, b) => a.number - b.number)
        .map((w) => ({
          workspaceId: w.workspace_id,
          label: w.label,
          agents: summaries.filter((s) => s.workspaceId === w.workspace_id)
            .sort((a, b) => compareAgents(a, b, (s) => this.changes.get(s.paneId)?.at ?? null)),
        }));
      return { herdr: 'ok', displayName, groups };
    } catch (e) {
      if (e instanceof HerdrUnavailableError || e instanceof HerdrError) {
        this.protocolOk = null;
        return { herdr: 'unavailable', displayName, groups: [] };
      }
      // 返回结构和预期不符：多半是 herdr 版本变了
      this.protocolOk = null;
      return { herdr: 'incompatible', displayName, groups: [] };
    }
  }

  /** 实时查询 pane 上当前的 agent（不定位对话记录）；pane 上没有 agent 时为 null。 */
  async getRaw(paneId: string): Promise<RawAgent | null> {
    const agents = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
    return agents.find((a) => a.pane_id === paneId) ?? null;
  }

  async identity(raw: RawAgent): Promise<string | null> {
    const owner = await this.processOwner(raw);
    // Codex 的标识要和打开页面时（resolve）用同一份对话记录
    const ref = raw.agent === 'codex' ? await this.ref(raw) : undefined;
    return this.agentIdentity(raw, owner, ref);
  }

  /**
   * 「你正在看的那个 agent 和那份对话」的标识。Codex 用解析出的对话记录路径，而不是终端标题：
   * 会话被命名或改名时记录不变、标识不变；/new、/resume 换了对话时记录变了、标识随之改变。
   */
  private agentIdentity(raw: RawAgent, { pid, started }: ProcessOwner, ref?: TranscriptRef): string | null {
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
    for (let i = 0; i < agents.length; i += SUMMARY_CONCURRENCY) {
      const batch = agents.slice(i, i + SUMMARY_CONCURRENCY);
      const refs = await Promise.all(batch.map((a) => this.ref(a)));
      batch.forEach((a, j) => {
        const ref = refs[j]!;
        if (ref.format) running.set(ref.path, a.pane_id);
        else if (a.agent === 'claude' || a.agent === 'codex') unconfirmed.push({ paneId: a.pane_id, kind: a.agent, cwd: a.cwd });
      });
    }
    return { running, unconfirmed };
  }

  cachedTranscript(paneId: string): TranscriptRef | undefined {
    return this.refs.get(paneId)?.ref;
  }

  markSeen(paneId: string, raw?: RawAgent): void {
    if (raw) {
      const seq = raw.completion_seq ?? 0;
      this.completions.set(paneId, { seq, terminalId: raw.terminal_id });
      this.d.seen.set(paneId, seq, raw.terminal_id);
      return;
    }
    const known = this.completions.get(paneId);
    if (!known) return;
    this.d.seen.set(paneId, known.seq, known.terminalId);
  }

  private async summarize(a: RawAgent): Promise<AgentSummary> {
    const ref = await this.ref(a);
    const seq = a.completion_seq ?? 0;
    this.completions.set(a.pane_id, { seq, terminalId: a.terminal_id });
    const seenSeq = this.d.seen.baseline(a.pane_id, seq, a.terminal_id);
    const observedAt = this.observe(a);
    const opened = ref.format ? await openTranscript(ref).catch(() => null) : null;
    const lastActivityAt = opened?.mtimeMs ?? observedAt;
    let turn: TurnState | null = null;
    let preview: string;
    try {
      if (a.agent_status === 'working' && ref.format && opened) {
        const cached = this.turns.get(a.pane_id);
        turn = await readOpenedTurn(opened, FORMATS[ref.format], cached?.path === ref.path ? cached.state : undefined)
          .catch(() => null);
        if (turn) this.turns.set(a.pane_id, { path: ref.path, state: turn });
      }
      preview = turn ? turn.action ?? '' : await this.preview(a, ref, opened);
    } finally {
      await opened?.file.close();
    }
    // 等你确认时这一轮还没结束：留着读到的位置，回到运行中接着数
    if (!turn && a.agent_status !== 'blocked') this.turns.delete(a.pane_id);
    return {
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      kind: a.agent,
      // Codex 标题里的线程 ID 只留在工作站
      title: (a.agent === 'codex' ? stripCodexThreadId(a.terminal_title_stripped ?? '') : a.terminal_title_stripped ?? '').trim() || a.agent,
      cwd: a.cwd,
      cwdName: basename(a.cwd) || a.cwd,
      status: a.agent_status,
      preview,
      lastActivityAt,
      unseen: seq > seenSeq && (a.agent_status === 'done' || a.agent_status === 'idle'),
      chatMode: ref.format ? 'chat' : 'terminal',
      ...(turn ? { turn: { steps: turn.steps, startedAt: turn.startedAt ?? observedAt } } : {}),
    };
  }

  private observe(a: RawAgent): number | null {
    const prev = this.changes.get(a.pane_id);
    if (!prev) {
      this.changes.set(a.pane_id, { seq: a.state_change_seq, at: null });
      return null;
    }
    if (prev.seq !== a.state_change_seq) {
      prev.seq = a.state_change_seq;
      prev.at = this.now();
    }
    return prev.at;
  }

  private async ref(a: RawAgent): Promise<TranscriptRef> {
    // Codex 按标题里的线程 ID 定位，换线程时 ID 变了就立即重新定位；没有 ID 的旧窗格按屏幕比对，herdr 的 revision 变了再比
    const titleId = a.agent === 'codex' ? codexTitleThreadId(a.terminal_title_stripped) : null;
    const legacy = a.agent === 'codex' && !titleId ? a.revision : null;
    const session = a.agent === 'codex' ? null : [a.agent_session?.kind, a.agent_session?.value];
    const key = JSON.stringify([a.terminal_id, a.agent, session, a.cwd, titleId, legacy]);
    const cached = this.refs.get(a.pane_id);
    const pendingRef = cached?.ref.format === null && isPendingReason(cached.ref.reason);
    const ttl = pendingRef ? AGY_LOG_PENDING_MS : REF_TTL_MS;
    if (cached && cached.key === key && (cached.ref.format === 'claude' || this.now() - cached.at < ttl)) {
      return cached.ref;
    }
    const ref = await locateTranscript(a, { herdr: this.d.herdr, config: this.d.config });
    this.refs.set(a.pane_id, { key, ref, at: this.now() });
    return ref;
  }

  private async preview(a: RawAgent, ref: TranscriptRef, opened: OpenTranscript | null): Promise<string> {
    const key = JSON.stringify(opened && a.agent_status !== 'blocked'
      ? [a.agent_status, opened.transcriptId, opened.size, opened.mtimeMs]
      : [a.terminal_id, a.revision, a.agent_status, ref.format && ref.path]);
    const cached = this.previews.get(a.pane_id);
    if (cached && cached.key === key) return cached.text;
    let text = '';
    try {
      if (a.agent_status === 'blocked') {
        const screen = await readVisible(this.d.herdr, a.pane_id);
        const dialog = this.dialogParser(screen);
        text = dialog ? firstNonEmptyLine(dialog.detail) || clip(dialog.title) : lastNonEmptyLine(screen);
      } else if (ref.format) {
        if (!opened) return '';
        text = (await readPreview(opened, FORMATS[ref.format], a.agent_status === 'working')) ?? '';
      } else {
        text = lastNonEmptyLine(await readVisible(this.d.herdr, a.pane_id));
      }
    } catch (e) {
      if (e instanceof HerdrUnavailableError) throw e;
      text = '';
    }
    this.previews.set(a.pane_id, { key, text });
    return text;
  }
}

const RANK: Record<AgentStatus, number> = { blocked: 0, working: 2, done: 3, idle: 3, unknown: 3 };

function tier(s: AgentSummary): number {
  return s.unseen && s.status !== 'blocked' ? 1 : RANK[s.status];
}

/**
 * 先按级别（等你处理、完成未读、运行中、其他），级别内新的在前：
 * 运行中的按这一轮开始的时间（运行时不停写记录，按最后活动排会来回跳），其余按卡片上的最后活动时间。
 * 时间未知的排在后面，再按窗格创建顺序。
 */
function compareAgents(a: AgentSummary, b: AgentSummary, startedAt: (s: AgentSummary) => number | null): number {
  const byTier = tier(a) - tier(b);
  if (byTier !== 0) return byTier;
  const ta = a.status === 'working' ? startedAt(a) : a.lastActivityAt;
  const tb = b.status === 'working' ? startedAt(b) : b.lastActivityAt;
  if (ta !== tb) {
    if (ta === null) return 1;
    if (tb === null) return -1;
    return tb - ta;
  }
  return paneOrdinal(a.paneId) - paneOrdinal(b.paneId);
}
