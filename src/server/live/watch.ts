import { createHash } from 'node:crypto';
import type { ScreenSnapshot, ServerMsg, ShownPage } from '../../shared/types.js';
import type { AgentService } from '../agents/service.js';
import type { TranscriptRef } from '../agents/locate.js';
import type { LiveDeps } from './hub.js';
import type { AgentFeed } from './feed.js';
import type { RawAgent } from '../herdr/types.js';
import { parseActivity } from '../activity.js';
import { readClaudeSuggestion } from '../agents/claude-suggestion.js';
import { readDialogScreen, readPromptFrame, readScreen, readVisibleResult } from '../screen.js';
import { FORMATS } from '../transcripts/records.js';
import { readOpenedSince } from '../transcripts/delta.js';
import { openTranscript, type OpenTranscript } from '../transcripts/file.js';
import { dropMissingToolImages } from '../transcripts/image-files.js';
import type { ClaudeQueueReader } from '../pending/claude-log.js';
import { parseAgyPendingInputs } from '../pending/agy-screen.js';
import { parseCodexPendingInputs } from '../pending/codex-screen.js';
import { errorLog } from '../errlog.js';

const WATCH_CONCURRENCY = 4;

/** 实时连接用到的那部分 WebSocket 接口。远程机器上的助手进程没有 WebSocket，用网关连过来的流代替。 */
export interface LiveSocket {
  readonly OPEN: number;
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: 'pong' | 'close' | 'error', listener: () => void): unknown;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** 不再读对方发来的数据。 */
  pause(): void;
  terminate(): void;
  ping(): void;
}

/** 在看远程机器上的窗格：订阅转给那台机器的助手进程，由它推送内容。 */
export interface RemoteWatch {
  machine: string;
  /** 手机发来的窗格 ID，带机器名。 */
  paneId: string;
  /** 转给助手进程的订阅消息，窗格 ID 已去掉机器名。 */
  message: string;
  relay: { send(line: string): void; close(): void } | null;
  /** 订阅已经送到过。之后断线时手机的读取位置可能已经前进，恢复后要让它重新加载。 */
  delivered: boolean;
}

export interface Client {
  socket: LiveSocket;
  token: string | null;
  /** 是否接收 agent 列表。网关替手机订阅远程窗格时不需要：列表由网关自己取来合并。 */
  feed: boolean;
  watch: Watch | null;
  remote: RemoteWatch | null;
  alive: boolean;
  messages: number;
  messageWindow: number;
}

const SUGGESTION_FAST_MS = 20_000;
const SUGGESTION_SLOW_MS = 5_000;

function sharedRead<T>(reads: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const existing = reads.get(key);
  if (existing) return existing;
  const pending = read();
  reads.set(key, pending);
  return pending;
}

interface WatchReads {
  target: Map<string, ReturnType<AgentService['resolve']>>;
  resolve: Map<string, ReturnType<AgentService['resolve']>>;
  file: Map<string, ReturnType<typeof openTranscript>>;
  delta: Map<string, ReturnType<typeof readOpenedSince>>;
  visible: Map<string, ReturnType<typeof readVisibleResult>>;
  screen: Map<string, Promise<{ snapshot: ScreenSnapshot; key: string | null }>>;
  claudeQueue: Map<string, Promise<void>>;
  screenQueue: Map<string, Promise<void>>;
  suggestion: Map<string, Promise<string | null>>;
}

export interface Watch {
  paneId: string;
  terminal: boolean;
  viewport: boolean;
  end: number | null;
  transcriptId: string | null;
  /** 手机声明自己正显示的页面；通知它重新加载后清掉，等它再次声明。 */
  page: ShownPage | null;
  chat: Extract<TranscriptRef, { path: string }> | null;
  cwd: string | null;
  checked: { size: number; mtimeMs: number } | null;
  chatBusy: boolean;
  screenKey: string | null;
  questionProbe?: string;
  activityKey: string | null;
  /** Claude 从什么时候起停着；不适用时为 null。 */
  idleSince: number | null;
  suggestionAt: number;
  /** 手机上现在显示的建议；还没告诉过它时为 undefined。 */
  suggestion?: string | null;
  pendingKey: string | null;
}

export class WatchPoll {
  constructor(
    private readonly d: LiveDeps,
    private readonly clients: ReadonlySet<Client>,
    private readonly feed: AgentFeed,
    private readonly send: (client: Client, msg: ServerMsg) => void,
    private readonly claudeQueue?: ClaudeQueueReader,
  ) {}

  async run(): Promise<void> {
    const clients = [...this.clients].filter((c) => c.watch);
    const reads: WatchReads = {
      target: new Map(), resolve: new Map(), file: new Map(), delta: new Map(), visible: new Map(),
      screen: new Map(), claudeQueue: new Map(), screenQueue: new Map(), suggestion: new Map(),
    };
    for (let i = 0; i < clients.length; i += WATCH_CONCURRENCY) {
      try {
        await Promise.allSettled(clients.slice(i, i + WATCH_CONCURRENCY).map((c) => this.tickClient(c, reads)));
      } finally {
        // 一个批次内复用已验证的描述符，元数据与增量读取始终来自同一个文件。
        await Promise.allSettled([...reads.file.values()].map(async (opened) => (await opened).file.close()));
        reads.file.clear();
      }
    }
  }

  private statusOf(paneId: string): RawAgent['agent_status'] | null {
    return this.feed.agents.get(paneId)?.status ?? null;
  }

  private resetChat(client: Client, watch: Watch): void {
    if (watch.end === null && !watch.page) return;
    watch.end = null;
    watch.page = null;
    this.send(client, { type: 'chat_reset', paneId: watch.paneId });
  }

  /**
   * 页面没能显示对话、或还没拿到可写的标识时，每轮重新确认一次，变了就让手机重新加载。
   * 正常显示对话的页面由 tickChat 按读取位置核对。
   */
  private async tickPage(client: Client, watch: Watch, reads: WatchReads): Promise<void> {
    const shown = watch.page;
    if (!shown || (shown.reason === null && shown.verified)) return;
    const now = await sharedRead(reads.target, watch.paneId, () => this.d.agents.resolve(watch.paneId, true)).catch(() => null);
    if (!now || client.watch !== watch || watch.page !== shown) return;
    const reason = now.transcript.format ? null : now.transcript.reason;
    const verified = now.agentId !== null;
    // 标识消失可能只是一次进程查询落空，写入时还会核对；只有自动审批结束时必须收回。
    const reverified = verified ? !shown.verified : shown.verified && reason === 'codexReview';
    if (reason !== shown.reason || reverified) this.resetChat(client, watch);
  }

  private async observeClaudePending(
    watch: Watch,
    info: OpenTranscript,
    status: RawAgent['agent_status'] | null,
    reads: WatchReads,
  ): Promise<void> {
    const tracker = this.d.pending;
    if (!tracker || !this.claudeQueue || watch.terminal || watch.chat?.format !== 'claude') return;
    if (status !== 'working' && status !== 'blocked' && !tracker.has(watch.paneId)) return;
    const scope = this.d.agents.sessionScope(watch.paneId);
    if (!scope || scope.agent !== 'claude') return;
    const queueKey = `${watch.paneId}|${info.transcriptId}|${info.size}|${info.mtimeMs}`;
    await sharedRead(reads.claudeQueue, queueKey, async () => {
      if (status) {
        tracker.syncScope(watch.paneId, {
          scopeKey: scope.scopeKey,
          agent: 'claude',
          status,
          transcriptId: info.transcriptId,
        });
      }
      const token = tracker.beginRead(watch.paneId);
      if (!token) return;
      const result = await this.claudeQueue!.read(watch.paneId, info, this.d.config.paths.uploadDir);
      tracker.applyObservation(watch.paneId, token, result.observation, result.consumed);
    }).catch((err) => {
      (this.d.errorLog ?? errorLog).report('live pending claude', err);
    });
  }

  private async tickChat(client: Client, watch: Watch, reads: WatchReads): Promise<void> {
    const after = watch.end;
    if (after === null || watch.chatBusy) return;
    watch.chatBusy = true;
    try {
      let ref = this.d.agents.cachedTranscript(watch.paneId);
      let resolvedStatus: RawAgent['agent_status'] | null = null;
      const liveCwd = this.feed.agents.get(watch.paneId)?.cwd;
      if (liveCwd !== undefined) watch.cwd = liveCwd;
      if (!watch.chat) {
        const target = await sharedRead(reads.resolve, watch.paneId, () => this.d.agents.resolve(watch.paneId));
        ref = target?.transcript;
        resolvedStatus = target?.raw.agent_status ?? null;
        if (target?.raw.cwd !== undefined) watch.cwd = target.raw.cwd;
      }
      const cwd = watch.cwd ?? undefined;
      if (client.watch !== watch) return;
      if ((!ref && this.feed.available && !this.statusOf(watch.paneId)) || (ref && !ref.format)) {
        this.resetChat(client, watch);
        return;
      }
      const current = ref?.format ? ref : watch.chat;
      if (!current) return;
      const fileKey = JSON.stringify([current.root, current.path]);
      const info = await sharedRead(reads.file, fileKey, () => openTranscript(current)).catch(() => null);
      if (client.watch !== watch) return;
      if (!info || (watch.transcriptId !== null && info.transcriptId !== watch.transcriptId)) {
        this.resetChat(client, watch);
        return;
      }
      watch.chat = current;
      watch.transcriptId = info.transcriptId;
      const status = this.statusOf(watch.paneId) ?? resolvedStatus;
      const { checked } = watch;
      const unchanged = info.size === after || (checked?.size === info.size && checked.mtimeMs === info.mtimeMs);
      if (!unchanged) {
        const images = cwd === undefined ? undefined : { paneId: watch.paneId, cwd, format: current.format, uploadRoot: this.d.config.paths.uploadDir };
        const deltaKey = JSON.stringify([current.format, fileKey, info.transcriptId, info.size, info.mtimeMs, after, images]);
        const delta = await sharedRead(reads.delta, deltaKey, async () => {
          const read = await readOpenedSince(info, FORMATS[current.format], after, info.transcriptId, images, images);
          return read.reset || cwd === undefined ? read : { ...read, items: await dropMissingToolImages(this.d.config, cwd, current, read.items) };
        });
        if (client.watch !== watch) return;
        if (delta.reset) {
          this.resetChat(client, watch);
          return;
        }
        watch.checked = { size: info.size, mtimeMs: info.mtimeMs };
        watch.end = delta.end;
        // 先推 chat_upsert 再更新 pending_inputs，避免吸收瞬间两条都不见
        if (delta.items.length > 0) this.send(client, { type: 'chat_upsert', paneId: watch.paneId, items: delta.items, end: delta.end });
      }
      await this.observeClaudePending(watch, info, status, reads);
    } catch (err) {
      // 读取期间文件变化或 herdr 暂时不可用时，下次轮询重试
      (this.d.errorLog ?? errorLog).report('live chat', err);
    } finally {
      watch.chatBusy = false;
    }
  }

  private async tickView(c: Client, w: Watch, reads: WatchReads): Promise<void> {
    const agent = this.feed.agents.get(w.paneId);
    const status = agent?.status ?? null;
    if (agent?.codexThread === 'review' && (status !== 'blocked' || (w.terminal && !w.viewport))) return;
    if (!w.terminal && status === 'working') {
      const vis = await sharedRead(reads.visible, w.paneId, () => readVisibleResult(this.d.herdr, w.paneId)).catch(() => null);
      if (vis) {
        const activity = parseActivity(vis.text);
        const key = JSON.stringify(activity);
        if (c.watch === w && key !== w.activityKey) {
          w.activityKey = key;
          this.send(c, { type: 'activity', paneId: w.paneId, activity });
        }
        if (this.d.pending && (agent?.kind === 'codex' || agent?.kind === 'agy')) {
          const kind = agent.kind;
          await sharedRead(reads.screenQueue, w.paneId, async () => {
            const scope = this.d.agents.sessionScope(w.paneId);
            if (!scope || scope.agent !== kind) return;
            this.d.pending!.syncScope(w.paneId, {
              scopeKey: scope.scopeKey,
              agent: kind,
              status: 'working',
              transcriptId: w.transcriptId,
            });
            const token = this.d.pending!.beginRead(w.paneId);
            if (!token) return;
            const opts = { truncated: vis.truncated, uploadRoot: this.d.config.paths.uploadDir };
            const obs = kind === 'codex'
              ? parseCodexPendingInputs(vis.text, opts)
              : parseAgyPendingInputs(vis.text, opts);
            this.d.pending!.applyObservation(w.paneId, token, obs);
          }).catch((err) => {
            (this.d.errorLog ?? errorLog).report(`live pending ${kind}`, err);
          });
        }
      }
    } else if (w.activityKey !== null) {
      w.activityKey = null;
      this.send(c, { type: 'activity', paneId: w.paneId, activity: null });
    }
    // Codex 的追问不会暂停工作。复用进度读取；空闲时仅在首次打开、记录变化或仍有提问时检查。
    const watchQuestions = agent?.kind === 'codex' && !w.terminal && agent.codexThread !== 'review';
    const probe = watchQuestions ? JSON.stringify([status, w.transcriptId, w.end, agent.codexThread]) : undefined;
    const checkQuestion = watchQuestions && (status === 'working' || w.screenKey !== null || w.questionProbe !== probe);
    if (status && (w.terminal || status === 'blocked' || checkQuestion)) {
      const raw = { pane_id: w.paneId, agent_status: status, agent: agent?.kind } as RawAgent;
      const dialogOnly = !w.terminal;
      const frameKey = JSON.stringify([w.paneId, status, w.viewport, dialogOnly]);
      const frame = await sharedRead(reads.screen, frameKey, async () => {
        const visible = () => sharedRead(reads.visible, w.paneId, () => readVisibleResult(this.d.herdr, w.paneId));
        if (dialogOnly) {
          const snapshot = await readDialogScreen(this.d.herdr, raw, visible, agent?.codexThread === 'side');
          const key = snapshot.question?.id ?? (snapshot.dialog ? JSON.stringify([snapshot.dialog, snapshot.questionShortcut]) : null);
          return { snapshot, key };
        }
        const snapshot = await readScreen(this.d.herdr, raw, w.viewport, visible, agent?.codexThread === 'side');
        // Herdr can redraw a menu without changing the pane revision.
        const digest = createHash('sha256').update(snapshot.text).digest('base64url');
        const key = JSON.stringify([status, digest, snapshot.dialog, snapshot.question?.id, snapshot.questionShortcut]);
        return { snapshot, key };
      }).catch(() => null);
      if (frame && c.watch === w) w.questionProbe = probe;
      if (frame && c.watch === w && frame.key !== w.screenKey) {
        w.screenKey = frame.key;
        this.send(c, { type: 'screen', snapshot: frame.snapshot });
      }
    } else {
      // 同一问题在下一次进入 blocked 时仍应推送。
      w.screenKey = null;
    }
  }

  /** 建议在答完几秒后才出现，所以刚停下时每轮都看，之后放慢。 */
  private async tickSuggestion(c: Client, w: Watch, reads: WatchReads): Promise<void> {
    const agent = this.feed.agents.get(w.paneId);
    if (w.terminal || agent?.kind !== 'claude' || (agent.status !== 'idle' && agent.status !== 'done')) {
      w.idleSince = null;
      w.suggestionAt = 0;
      if (w.suggestion) this.send(c, { type: 'suggestion', paneId: w.paneId, text: null });
      w.suggestion = undefined;
      return;
    }
    const now = Date.now();
    w.idleSince ??= now;
    if (now - w.idleSince > SUGGESTION_FAST_MS && now - w.suggestionAt < SUGGESTION_SLOW_MS) return;
    w.suggestionAt = now;
    const text = await sharedRead(reads.suggestion, w.paneId, async () =>
      readClaudeSuggestion((await readPromptFrame(this.d.herdr, w.paneId)).text)).catch(() => undefined);
    if (text === undefined || c.watch !== w || w.idleSince === null || text === w.suggestion) return;
    w.suggestion = text;
    this.send(c, { type: 'suggestion', paneId: w.paneId, text });
  }

  private async tickClient(c: Client, reads: WatchReads): Promise<void> {
    const watch = c.watch;
    if (!watch || !this.clients.has(c)) return;
    await Promise.allSettled([this.tickPage(c, watch, reads), this.tickChat(c, watch, reads), this.tickView(c, watch, reads), this.tickSuggestion(c, watch, reads)]);
  }
}
