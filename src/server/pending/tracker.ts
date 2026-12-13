// 运行中 agent 的待处理输入跟踪器：合并原生观测与手机刚提交的短寿命过渡态，按会话严格隔离并限制内存与推送体积。
import type { AgentStatus, PendingAttachment, PendingInput, PendingInputs, ServerMsg } from '../../shared/types.js';

export type PendingInputsMsg = Extract<ServerMsg, { type: 'pending_inputs' }>;

export interface ObservedInput {
  /** 同会话内稳定键（如 Claude JSONL 字节偏移），缺省时按内容顺序对齐。 */
  key?: string;
  text: string;
  truncated?: true;
  mode: 'steer' | 'queue' | 'unknown';
  attachments?: PendingAttachment[];
}

export type QueueObservation =
  | { state: 'known'; items: ObservedInput[] }
  | { state: 'partial'; items: ObservedInput[] }
  | { state: 'unknown' };

export interface PendingScope {
  scopeKey: string;
  agent: string;
  status: AgentStatus;
  transcriptId?: string | null;
}

export interface SubmitPendingInput {
  scopeKey: string;
  agent: string;
  transcriptId?: string | null;
  opKey: string | null;
  text: string;
  attachments?: PendingAttachment[];
  startedAt?: number;
}

export interface ReadToken {
  version: number;
  scopeKey: string;
  transcriptId: string | null;
}

export const MAX_PENDING_SESSIONS = 32;
export const MAX_TRACKED_ITEMS = 32;
export const MAX_SESSION_BYTES = 32 * 1024;
export const MAX_VISIBLE_ITEMS = 8;
export const MAX_ITEM_CODEPOINTS = 240;
export const MAX_ATTACHMENT_COUNT = 4;
export const MAX_ATTACHMENT_NAME_CODEPOINTS = 100;
export const MAX_WIRE_BYTES = 8 * 1024;

export const SUBMITTED_GRACE_MS = 2_000;
export const EMPTY_STREAK_CLEAR = 2;
export const SUBMITTED_TTL_MS = 15_000;
export const CONSUMED_TTL_MS = 8_000;
export const IDLE_GRACE_MS = 3_000;

interface TrackedObserved {
  id: string;
  key?: string;
  rawText: string;
  rawNorm: string;
  rawTruncated: boolean;
  rawAttachmentsKey: string;
  text: string;
  normText: string;
  truncated: boolean;
  mode: 'steer' | 'queue' | 'unknown';
  attachments?: PendingAttachment[];
  firstSeenAt: number;
  claimedBySubmit: boolean;
}

interface TrackedSubmitted {
  id: string;
  opKey: string | null;
  text: string;
  normText: string;
  truncated: boolean;
  attachments?: PendingAttachment[];
  startedAt: number;
  at: number;
  emptyMisses: number;
}

interface ConsumedEntry {
  normText: string;
  attachmentNames: string;
  at: number;
}

interface SessionState {
  paneId: string;
  scopeKey: string;
  agent: string;
  status: AgentStatus;
  transcriptId: string | null;
  version: number;
  observed: TrackedObserved[];
  observedState: 'known' | 'partial' | 'unknown';
  submitted: TrackedSubmitted[];
  recentlyConsumed: ConsumedEntry[];
  idleSince: number | null;
  nextId: number;
  lastEmittedKey: string;
}

export function normalizePendingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clipCodePoints(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const chars = [...text];
  if (chars.length <= max) return { text, truncated: false };
  return { text: chars.slice(0, max).join(''), truncated: true };
}

function sanitizeText(text: string): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return clipCodePoints(clean, MAX_ITEM_CODEPOINTS);
}

function sanitizeAttachments(attachments?: PendingAttachment[]): PendingAttachment[] | undefined {
  if (!attachments?.length) return undefined;
  const result: PendingAttachment[] = [];
  for (const a of attachments) {
    if (result.length >= MAX_ATTACHMENT_COUNT) break;
    const clean = a.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!clean) continue;
    const clipped = clipCodePoints(clean, MAX_ATTACHMENT_NAME_CODEPOINTS);
    result.push({ kind: a.kind === 'image' ? 'image' : 'file', name: clipped.text });
  }
  return result.length ? result : undefined;
}

function attachmentKey(attachments?: PendingAttachment[]): string {
  return attachments?.length ? attachments.map((a) => `${a.kind}:${a.name}`).join('\0') : '';
}

function stripTrailingEllipsis(norm: string): string {
  return norm.replace(/(?:\.\.\.|…)+$/, '').trimEnd();
}

function matchesObservedAndSubmitted(obs: { rawNorm: string; rawTruncated: boolean; attachments?: PendingAttachment[] }, sub: { normText: string; attachments?: PendingAttachment[] }): boolean {
  if (obs.rawNorm && sub.normText) {
    if (obs.rawNorm === sub.normText) return true;
    const prefix = stripTrailingEllipsis(obs.rawNorm);
    if (obs.rawTruncated && prefix.length >= 6 && sub.normText.startsWith(prefix)) return true;
    // 屏幕预览可能比 240 字符更长或手机提交在 tracker 中已裁剪到 240 字符
    if (sub.normText.length >= 6 && obs.rawNorm.startsWith(sub.normText)) return true;
    if (obs.rawTruncated && prefix.length > 0 && prefix.length < 6 && sub.normText.startsWith(prefix)) return true;
    return false;
  }
  if (!obs.rawNorm && !sub.normText) {
    const obsAtt = attachmentKey(obs.attachments);
    const subAtt = attachmentKey(sub.attachments);
    if (obsAtt && subAtt) return obsAtt === subAtt;
    // 仅附件消息在 Codex 屏幕上可能因截断剥离路径后只剩空文本
    return Boolean(subAtt && (obs.rawTruncated || obsAtt));
  }
  return false;
}

function matchesConsumed(consumed: ConsumedEntry, sub: { normText: string; attachments?: PendingAttachment[] }): boolean {
  if (consumed.normText && sub.normText) {
    return consumed.normText === sub.normText || consumed.normText.startsWith(sub.normText) || sub.normText.startsWith(consumed.normText);
  }
  if (!consumed.normText && !sub.normText) {
    return Boolean(sub.attachments?.length) && (!consumed.attachmentNames || consumed.attachmentNames === attachmentKey(sub.attachments));
  }
  return false;
}

function sessionBytes(s: SessionState): number {
  let bytes = 0;
  for (const o of s.observed) {
    bytes += Buffer.byteLength(o.text) + Buffer.byteLength(o.rawText);
    for (const a of o.attachments ?? []) bytes += Buffer.byteLength(a.name) + 16;
  }
  for (const sub of s.submitted) {
    bytes += Buffer.byteLength(sub.text);
    for (const a of sub.attachments ?? []) bytes += Buffer.byteLength(a.name) + 16;
  }
  for (const c of s.recentlyConsumed) bytes += Buffer.byteLength(c.normText) + Buffer.byteLength(c.attachmentNames);
  return bytes;
}

function buildWirePending(s: SessionState): PendingInputs | null {
  const all: PendingInput[] = [];
  for (const o of s.observed) {
    if (!o.text && !o.attachments?.length) continue;
    all.push({
      id: o.id,
      text: o.text,
      ...(o.truncated ? { truncated: true as const } : {}),
      mode: o.mode,
      state: 'observed',
      ...(o.attachments?.length ? { attachments: o.attachments } : {}),
    });
  }
  for (const sub of s.submitted) {
    all.push({
      id: sub.id,
      text: sub.text,
      ...(sub.truncated ? { truncated: true as const } : {}),
      mode: 'unknown',
      state: 'submitted',
      ...(sub.attachments?.length ? { attachments: sub.attachments } : {}),
    });
  }
  if (all.length === 0) return null;

  const visible = all.slice(0, MAX_VISIBLE_ITEMS);
  let more = all.length - visible.length;
  const partial = s.observedState === 'partial' ? (true as const) : undefined;

  const pack = (): PendingInputs => ({
    items: visible,
    ...(more > 0 ? { more } : {}),
    ...(partial ? { partial } : {}),
  });

  let payload = pack();
  while (Buffer.byteLength(JSON.stringify(payload)) > MAX_WIRE_BYTES) {
    if (visible.length > 1) {
      visible.pop();
      more++;
      payload = pack();
      continue;
    }
    const only = visible[0]!;
    if (only.text.length > 32) {
      const chars = [...only.text];
      only.text = chars.slice(0, Math.floor(chars.length / 2)).join('');
      only.truncated = true;
      payload = pack();
      continue;
    }
    if (only.attachments?.length) {
      only.attachments = only.attachments.slice(0, only.attachments.length - 1);
      if (!only.attachments.length) delete only.attachments;
      payload = pack();
      continue;
    }
    break;
  }
  return payload;
}

export class PendingInputTracker {
  private readonly sessions = new Map<string, SessionState>();
  private readonly listeners = new Set<(paneId: string, msg: PendingInputsMsg) => void>();
  private readonly now: () => number;

  constructor(opts?: { now?: () => number }) {
    this.now = opts?.now ?? Date.now;
  }

  subscribe(fn: (paneId: string, msg: PendingInputsMsg) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private touch(paneId: string, state: SessionState): void {
    if (this.sessions.has(paneId)) this.sessions.delete(paneId);
    else if (this.sessions.size >= MAX_PENDING_SESSIONS) {
      const oldest = this.sessions.keys().next();
      if (!oldest.done) this.sessions.delete(oldest.value);
    }
    this.sessions.set(paneId, state);
  }

  private makeSession(paneId: string, scopeKey: string, agent: string, status: AgentStatus, transcriptId: string | null, version = 1): SessionState {
    return {
      paneId,
      scopeKey,
      agent,
      status,
      transcriptId,
      version,
      observed: [],
      observedState: 'unknown',
      submitted: [],
      recentlyConsumed: [],
      idleSince: null,
      nextId: 1,
      lastEmittedKey: JSON.stringify({ transcriptId: undefined, pending: null }),
    };
  }

  private emitIfChanged(s: SessionState): void {
    const pending = buildWirePending(s);
    const msg: PendingInputsMsg = {
      type: 'pending_inputs',
      paneId: s.paneId,
      ...(s.transcriptId ? { transcriptId: s.transcriptId } : {}),
      pending,
    };
    const key = JSON.stringify({ transcriptId: msg.transcriptId, pending: msg.pending });
    if (key === s.lastEmittedKey) return;
    s.lastEmittedKey = key;
    for (const listener of this.listeners) listener(s.paneId, msg);
  }

  private resetSession(s: SessionState, scopeKey: string, agent: string, status: AgentStatus, transcriptId: string | null): void {
    s.scopeKey = scopeKey;
    s.agent = agent;
    s.status = status;
    s.transcriptId = transcriptId;
    s.version++;
    s.observed = [];
    s.observedState = 'unknown';
    s.submitted = [];
    s.recentlyConsumed = [];
    s.idleSince = null;
    this.emitIfChanged(s);
  }

  private pruneExpired(s: SessionState, now: number): void {
    if (s.submitted.length) {
      s.submitted = s.submitted.filter((sub) => now - sub.at < SUBMITTED_TTL_MS);
    }
    if (s.recentlyConsumed.length) {
      s.recentlyConsumed = s.recentlyConsumed.filter((c) => now - c.at < CONSUMED_TTL_MS);
    }
  }

  private enforceBudget(s: SessionState): void {
    if (s.observed.length > MAX_TRACKED_ITEMS) s.observed = s.observed.slice(0, MAX_TRACKED_ITEMS);
    if (s.submitted.length > MAX_TRACKED_ITEMS) s.submitted = s.submitted.slice(-MAX_TRACKED_ITEMS);
    if (s.recentlyConsumed.length > MAX_TRACKED_ITEMS) s.recentlyConsumed = s.recentlyConsumed.slice(-MAX_TRACKED_ITEMS);
    while (sessionBytes(s) > MAX_SESSION_BYTES) {
      if (s.recentlyConsumed.length) s.recentlyConsumed.shift();
      else if (s.submitted.length) s.submitted.shift();
      else if (s.observed.length > 1) s.observed.pop();
      else break;
    }
  }

  /** 同步窗格当前会话作用域与运行状态；切换会话或结束超宽限期后清空队列。 */
  syncScope(paneId: string, scope: PendingScope): void {
    const now = this.now();
    const tid = scope.transcriptId ?? null;
    const existing = this.sessions.get(paneId);
    if (!existing) {
      if (scope.status !== 'working' && scope.status !== 'blocked') return;
      const created = this.makeSession(paneId, scope.scopeKey, scope.agent, scope.status, tid);
      this.touch(paneId, created);
      return;
    }
    this.touch(paneId, existing);

    const transcriptChanged = existing.transcriptId !== null && tid !== null && existing.transcriptId !== tid;
    if (existing.scopeKey !== scope.scopeKey || existing.agent !== scope.agent || transcriptChanged) {
      this.resetSession(existing, scope.scopeKey, scope.agent, scope.status, tid);
      if (scope.status !== 'working' && scope.status !== 'blocked') this.sessions.delete(paneId);
      return;
    }
    if (existing.transcriptId === null && tid !== null) existing.transcriptId = tid;
    existing.status = scope.status;
    this.pruneExpired(existing, now);

    if (scope.status === 'working' || scope.status === 'blocked') {
      existing.idleSince = null;
      this.emitIfChanged(existing);
      return;
    }

    if (scope.status === 'unknown') {
      this.resetSession(existing, scope.scopeKey, scope.agent, scope.status, tid);
      this.sessions.delete(paneId);
      return;
    }

    // working -> done/idle：保留 3 秒宽限期吸收多轮出队间隙的短暂空闲抖动
    if (existing.observed.length === 0 && existing.submitted.length === 0) {
      this.emitIfChanged(existing);
      this.sessions.delete(paneId);
      return;
    }
    if (existing.idleSince === null) {
      existing.idleSince = now;
      this.emitIfChanged(existing);
      return;
    }
    if (now - existing.idleSince >= IDLE_GRACE_MS) {
      this.resetSession(existing, scope.scopeKey, scope.agent, scope.status, tid);
      this.sessions.delete(paneId);
      return;
    }
    this.emitIfChanged(existing);
  }

  beginRead(paneId: string): ReadToken | null {
    const s = this.sessions.get(paneId);
    if (!s) return null;
    return { version: s.version, scopeKey: s.scopeKey, transcriptId: s.transcriptId };
  }

  /** 手机在 agent 运行中发送成功后登记短寿命过渡态，并立刻通知监听者消除轮询延迟。 */
  recordSubmitted(paneId: string, input: SubmitPendingInput): void {
    const now = this.now();
    const startedAt = input.startedAt ?? now;
    const tid = input.transcriptId ?? null;
    let s = this.sessions.get(paneId);
    if (!s) {
      s = this.makeSession(paneId, input.scopeKey, input.agent, 'working', tid);
      this.touch(paneId, s);
    } else {
      this.touch(paneId, s);
      const transcriptChanged = s.transcriptId !== null && tid !== null && s.transcriptId !== tid;
      if (s.scopeKey !== input.scopeKey || s.agent !== input.agent || transcriptChanged) {
        this.resetSession(s, input.scopeKey, input.agent, 'working', tid);
      } else {
        if (s.transcriptId === null && tid !== null) s.transcriptId = tid;
        s.status = 'working';
        s.idleSince = null;
      }
    }

    this.pruneExpired(s, now);
    if (input.opKey && s.submitted.some((sub) => sub.opKey === input.opKey)) return;

    const clipped = sanitizeText(input.text);
    const attachments = sanitizeAttachments(input.attachments);
    if (!clipped.text && !attachments?.length) return;
    const normText = normalizePendingText(clipped.text);

    // 如果本次提交发送期间轮询已经原生观测到它，认领该观测项而不重复排队
    const alreadyObserved = s.observed.find(
      (o) => !o.claimedBySubmit && o.firstSeenAt >= startedAt && matchesObservedAndSubmitted(o, { normText, attachments }),
    );
    if (alreadyObserved) {
      alreadyObserved.claimedBySubmit = true;
      if (alreadyObserved.rawTruncated && clipped.text) {
        alreadyObserved.text = clipped.text;
        alreadyObserved.normText = normText;
        alreadyObserved.truncated = clipped.truncated;
      }
      if (!alreadyObserved.attachments?.length && attachments?.length) {
        alreadyObserved.attachments = attachments;
      }
      this.emitIfChanged(s);
      return;
    }

    // 如果提交发送期间已被立即吸收出队，直接核销，不留幽灵项
    const consumedIdx = s.recentlyConsumed.findIndex(
      (c) => c.at >= startedAt && matchesConsumed(c, { normText, attachments }),
    );
    if (consumedIdx >= 0) {
      s.recentlyConsumed.splice(consumedIdx, 1);
      return;
    }

    s.submitted.push({
      id: `sub-${s.version}-${s.nextId++}`,
      opKey: input.opKey,
      text: clipped.text,
      normText,
      truncated: clipped.truncated,
      ...(attachments ? { attachments } : {}),
      startedAt,
      at: now,
      emptyMisses: 0,
    });
    this.enforceBudget(s);
    this.emitIfChanged(s);
  }

  /** 应用一次原生队列观测；旧版本或已切会话的异步结果会被直接丢弃。 */
  applyObservation(
    paneId: string,
    token: ReadToken,
    obs: QueueObservation,
    consumed?: Array<{ text: string; attachments?: PendingAttachment[] }>,
  ): void {
    const s = this.sessions.get(paneId);
    if (!s) return;
    if (s.version !== token.version || s.scopeKey !== token.scopeKey) return;
    if (token.transcriptId !== null && s.transcriptId !== null && token.transcriptId !== s.transcriptId) return;

    const now = this.now();
    this.touch(paneId, s);
    this.pruneExpired(s, now);

    // 先处理明确观测到的出队/吸收事件，1 对 1 核销待确认的 submitted
    if (consumed?.length) {
      for (const item of consumed) {
        const entry: ConsumedEntry = {
          normText: normalizePendingText(item.text),
          attachmentNames: attachmentKey(sanitizeAttachments(item.attachments)),
          at: now,
        };
        if (!entry.normText && !entry.attachmentNames) continue;
        const idx = s.submitted.findIndex((sub) => matchesConsumed(entry, sub));
        if (idx >= 0) s.submitted.splice(idx, 1);
        else s.recentlyConsumed.push(entry);
      }
    }

    if (obs.state === 'unknown') {
      this.enforceBudget(s);
      this.emitIfChanged(s);
      return;
    }

    s.observedState = obs.state;

    // 1 对 1 沿用上一帧已观测到的项（保留 id、firstSeenAt、认领标记及补全后的预览）
    const prevPool = s.observed.map((entry, idx) => ({ entry, idx, used: false }));
    const nextObserved: TrackedObserved[] = [];
    const newlySeen: TrackedObserved[] = [];

    for (const raw of obs.items.slice(0, MAX_TRACKED_ITEMS)) {
      const clipped = sanitizeText(raw.text);
      const attachments = sanitizeAttachments(raw.attachments);
      if (!clipped.text && !attachments?.length && !raw.truncated) continue;
      const rawNorm = normalizePendingText(clipped.text);
      const rawTruncated = Boolean(raw.truncated || clipped.truncated);
      const rawAttachmentsKey = attachmentKey(attachments);

      let reused = raw.key
        ? prevPool.find((p) => !p.used && p.entry.key === raw.key)
        : undefined;
      if (!reused && !raw.key) {
        reused = prevPool.find(
          (p) => !p.used && p.entry.mode === raw.mode && p.entry.rawNorm === rawNorm && p.entry.rawAttachmentsKey === rawAttachmentsKey,
        );
      }
      if (reused) {
        reused.used = true;
        reused.entry.mode = raw.mode;
        if (!reused.entry.attachments?.length && attachments?.length) reused.entry.attachments = attachments;
        nextObserved.push(reused.entry);
      } else {
        const created: TrackedObserved = {
          id: `obs-${s.version}-${s.nextId++}`,
          ...(raw.key ? { key: raw.key } : {}),
          rawText: clipped.text,
          rawNorm,
          rawTruncated,
          rawAttachmentsKey,
          text: clipped.text,
          normText: rawNorm,
          truncated: rawTruncated,
          mode: raw.mode,
          ...(attachments ? { attachments } : {}),
          firstSeenAt: now,
          claimedBySubmit: false,
        };
        nextObserved.push(created);
        newlySeen.push(created);
      }
    }

    // 用本帧新出现的观测项 1 对 1 确认 submitted
    for (const item of newlySeen) {
      const subIdx = s.submitted.findIndex(
        (sub) => item.firstSeenAt >= sub.startedAt && matchesObservedAndSubmitted(item, sub),
      );
      if (subIdx < 0) continue;
      const [sub] = s.submitted.splice(subIdx, 1);
      item.claimedBySubmit = true;
      if (item.rawTruncated && sub!.text) {
        item.text = sub!.text;
        item.normText = sub!.normText;
        item.truncated = sub!.truncated;
      }
      if (!item.attachments?.length && sub!.attachments?.length) {
        item.attachments = sub!.attachments;
      }
    }

    s.observed = nextObserved;

    // 明确观测到空队列：超过 2 秒初始宽限期后连续 2 次空队列就提前清理未确认的 submitted
    if (obs.state === 'known' && nextObserved.length === 0) {
      s.submitted = s.submitted.filter((sub) => {
        if (now - sub.at < SUBMITTED_GRACE_MS) return true;
        sub.emptyMisses++;
        return sub.emptyMisses < EMPTY_STREAK_CLEAR;
      });
    } else if (nextObserved.length > 0) {
      for (const sub of s.submitted) sub.emptyMisses = 0;
    }

    this.enforceBudget(s);
    this.emitIfChanged(s);
    if ((s.status === 'done' || s.status === 'idle') && s.observed.length === 0 && s.submitted.length === 0) {
      this.sessions.delete(paneId);
    }
  }

  snapshot(paneId: string): PendingInputsMsg {
    const s = this.sessions.get(paneId);
    if (!s) return { type: 'pending_inputs', paneId, pending: null };
    const now = this.now();
    this.pruneExpired(s, now);
    if ((s.status === 'done' || s.status === 'idle') && s.idleSince !== null && now - s.idleSince >= IDLE_GRACE_MS) {
      this.resetSession(s, s.scopeKey, s.agent, s.status, s.transcriptId);
      this.sessions.delete(paneId);
      return { type: 'pending_inputs', paneId, pending: null };
    }
    return {
      type: 'pending_inputs',
      paneId,
      ...(s.transcriptId ? { transcriptId: s.transcriptId } : {}),
      pending: buildWirePending(s),
    };
  }

  has(paneId: string): boolean {
    return this.sessions.has(paneId);
  }

  trackedPaneIds(): string[] {
    return [...this.sessions.keys()];
  }

  clear(paneId: string): void {
    const s = this.sessions.get(paneId);
    if (!s) return;
    this.resetSession(s, s.scopeKey, s.agent, 'unknown', null);
    this.sessions.delete(paneId);
  }

  prune(livePaneIds: ReadonlySet<string>): void {
    for (const paneId of [...this.sessions.keys()]) {
      if (!livePaneIds.has(paneId)) this.clear(paneId);
    }
  }
}
