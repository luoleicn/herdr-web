import { basename } from 'node:path';
import type { AgentStatus, AgentSummary, AgentsSnapshot, Dialog, WorkspaceGroup } from '../../shared/types.js';
import type { Config } from '../config.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { HerdrShapeError, normalizeAgents, type ProcessInfoResult, type RawAgent, type SnapshotResult, type WorkspaceListResult } from '../herdr/types.js';
import { FORMATS, lastAssistantLine } from '../transcripts/paging.js';
import { transcriptState } from '../transcripts/file.js';
import { codexThreadName } from '../transcripts/codex.js';
import { parseDialog } from '../dialog.js';
import { readVisible } from '../screen.js';
import { locateTranscript, procStartMs, REASONS, type TranscriptRef } from './locate.js';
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

function paneNumber(paneId: string): number {
  const m = /:p(\d+)$/.exec(paneId);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

export class AgentService {
  private protocolOk: boolean | null = null;
  private protocolCheckedAt = 0;
  private readonly refs = new Map<string, { key: string; ref: TranscriptRef; at: number; ownerKey?: string }>();
  private readonly previews = new Map<string, { key: string; text: string }>();
  private readonly changes = new Map<string, { seq: number; at: number | null }>();
  private readonly completions = new Map<string, { seq: number; terminalId?: string }>();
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
      for (const cache of [this.refs, this.previews, this.changes, this.completions]) {
        for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id);
      }
      const summaries: AgentSummary[] = [];
      for (let i = 0; i < agents.length; i += SUMMARY_CONCURRENCY) {
        const batch = await Promise.allSettled(agents.slice(i, i + SUMMARY_CONCURRENCY).map((a) => this.summarize(a, agents)));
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
          agents: summaries.filter((s) => s.workspaceId === w.workspace_id).sort(compareAgents),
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
    // Codex 的标识要和打开页面时（resolve）用同一套对话记录解析：同样的全部 agent 列表、同样的进程信息
    let ref: TranscriptRef | undefined;
    if (raw.agent === 'codex') {
      const all = normalizeAgents(await this.d.herdr.request<unknown>('agent.list', {}));
      ref = await this.ref(raw, all, owner);
    }
    return this.agentIdentity(raw, owner, ref);
  }

  /**
   * 「你正在看的那个 agent 和那份对话」的标识。Codex 用解析出的对话记录路径，而不是终端标题：
   * 会话被命名或改名时记录不变、标识不变；/new、/resume 换了对话时记录变了、标识随之改变。
   */
  private agentIdentity(raw: RawAgent, { pid, started }: ProcessOwner, ref?: TranscriptRef): string | null {
    if (ref?.format === null && (ref.reason === REASONS.codexConflict || ref.reason === REASONS.codexBusy)) return null;
    const native = raw.agent_session;
    const session = native?.agent === raw.agent && native.value ? [native.kind, native.value] : null;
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
    const owner = includeIdentity || raw.agent === 'codex' ? await this.processOwner(raw) : undefined;
    const transcript = await this.ref(raw, agents, raw.agent === 'codex' ? owner : undefined);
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
      const refs = await Promise.all(batch.map((a) => this.ref(a, agents)));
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

  private async summarize(a: RawAgent, all: RawAgent[]): Promise<AgentSummary> {
    const ref = await this.ref(a, all);
    const seq = a.completion_seq ?? 0;
    this.completions.set(a.pane_id, { seq, terminalId: a.terminal_id });
    const seenSeq = this.d.seen.baseline(a.pane_id, seq, a.terminal_id);
    const observedAt = this.observe(a);
    let lastActivityAt: number | null = observedAt;
    if (ref.format) {
      lastActivityAt = (await transcriptState(ref).catch(() => null))?.mtimeMs ?? observedAt;
    }
    return {
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      kind: a.agent,
      title: a.terminal_title_stripped?.trim() || a.agent,
      cwd: a.cwd,
      cwdName: basename(a.cwd) || a.cwd,
      status: a.agent_status,
      preview: await this.preview(a, ref),
      lastActivityAt,
      unseen: seq > seenSeq && (a.agent_status === 'done' || a.agent_status === 'idle'),
      chatMode: ref.format ? 'chat' : 'terminal',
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

  private async ref(a: RawAgent, all: RawAgent[], owner?: ProcessOwner): Promise<TranscriptRef> {
    const peers = a.agent === 'codex' && !a.agent_session?.value
      ? all.filter(p => p.agent === 'codex' && p.cwd === a.cwd).map(p => [p.pane_id, codexThreadName(p.terminal_title_stripped, p.cwd)])
      : null;
    const nativeTitle = a.agent === 'codex' && a.agent_session?.agent === 'codex' ? codexThreadName(a.terminal_title_stripped, a.cwd) : null;
    const key = JSON.stringify([a.terminal_id, a.agent, a.agent_session?.kind, a.agent_session?.value, a.cwd, peers, nativeTitle]);
    const ownerKey = owner && JSON.stringify(owner);
    const cached = this.refs.get(a.pane_id);
    const pendingRef = cached?.ref.format === null && (cached.ref.reason === REASONS.agyMissing || cached.ref.reason === REASONS.codexBusy);
    const ttl = pendingRef ? AGY_LOG_PENDING_MS : REF_TTL_MS;
    if (cached && cached.key === key && (ownerKey === undefined || cached.ownerKey === ownerKey) &&
      (cached.ref.format === 'claude' || this.now() - cached.at < ttl)) {
      return cached.ref;
    }
    const ref = await locateTranscript(a, {
      herdr: this.d.herdr,
      config: this.d.config,
      all,
      procStart: this.d.procStart,
      codexStart: owner?.started,
    });
    this.refs.set(a.pane_id, { key, ref, at: this.now(), ownerKey });
    return ref;
  }

  private async preview(a: RawAgent, ref: TranscriptRef): Promise<string> {
    const key = JSON.stringify([a.revision, a.agent_status, ref.format && ref.path]);
    const cached = this.previews.get(a.pane_id);
    if (cached && cached.key === key) return cached.text;
    let text = '';
    try {
      if (a.agent_status === 'blocked') {
        const screen = await readVisible(this.d.herdr, a.pane_id);
        const dialog = this.dialogParser(screen);
        text = dialog ? firstNonEmptyLine(dialog.detail) || clip(dialog.title) : lastNonEmptyLine(screen);
      } else if (ref.format) {
        text = (await lastAssistantLine(ref, FORMATS[ref.format])) ?? '';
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

function compareAgents(a: AgentSummary, b: AgentSummary): number {
  const ra = a.unseen && a.status !== 'blocked' ? 1 : RANK[a.status];
  const rb = b.unseen && b.status !== 'blocked' ? 1 : RANK[b.status];
  return ra - rb || paneNumber(a.paneId) - paneNumber(b.paneId);
}
