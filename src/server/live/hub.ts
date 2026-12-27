// 实时推送：有手机连着时才轮询 herdr；只推变化。
import { AgentFeed } from './feed.js';
import { WatchPoll, type Client, type Watch } from './watch.js';
import type { FastifyPluginAsync } from 'fastify';
import type WebSocket from 'ws';
import { TRANSCRIPT_REASONS, type ServerMsg, type ShownPage } from '../../shared/types.js';
import type { Config } from '../config.js';
import type { AgentService } from '../agents/service.js';
import type { PendingInputTracker, PendingInputsMsg } from '../pending/tracker.js';
import { ClaudeQueueReader } from '../pending/claude-log.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import type { HerdrClient } from '../herdr/client.js';
import { isIdentity } from '../identity.js';
import { cookieFromHeader, deviceForToken } from '../http/guard.js';
import { errorLog, type ErrorLog } from '../errlog.js';

export interface LiveDeps {
  agents: AgentService;
  pending?: PendingInputTracker;
  herdr: HerdrClient;
  config: Config;
  sessions: SessionStore;
  devices: DeviceStore;
  intervals?: { agentsMs: number; watchMs: number; heartbeatMs?: number };
  errorLog?: ErrorLog;
}

const CLIENT_LIMIT = 16;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const EMPTY_PENDING_KEY = JSON.stringify({ transcriptId: undefined, pending: null });

function pendingKeyOf(msg: PendingInputsMsg): string {
  return JSON.stringify({ transcriptId: msg.transcriptId, pending: msg.pending });
}

function shownPage(v: unknown): ShownPage | null {
  if (typeof v !== 'object' || v === null) return null;
  const { reason, verified } = v as Record<string, unknown>;
  const known = reason === null ? null : TRANSCRIPT_REASONS.find((r) => r === reason);
  return known === undefined || typeof verified !== 'boolean' ? null : { reason: known, verified };
}

export class LiveHub {
  private readonly clients = new Set<Client>();
  private readonly claudeQueue = new ClaudeQueueReader();
  private readonly unsubscribePending: (() => void) | null;
  private agentsTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private feed = new AgentFeed();
  private agentsBusy = false;
  private watchBusy = false;
  private readonly agentsMs: number;
  private readonly watchMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly d: LiveDeps) {
    this.agentsMs = d.intervals?.agentsMs ?? 1500;
    this.watchMs = d.intervals?.watchMs ?? 1000;
    this.heartbeatMs = d.intervals?.heartbeatMs ?? 30_000;
    this.unsubscribePending = d.pending
      ? d.pending.subscribe((paneId, msg) => this.broadcastPending(paneId, msg))
      : null;
  }

  add(socket: WebSocket, token: string | null, delta = false, compact = false): void {
    if (this.clients.size >= CLIENT_LIMIT) {
      socket.close(1013, 'client limit');
      return;
    }
    const client: Client = {
      socket,
      delta,
      compact,
      token,
      watch: null,
      alive: true,
      messages: 0,
      messageWindow: Date.now(),
    };
    this.clients.add(client);
    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data) => {
      client.alive = true;
      const now = Date.now();
      if (now - client.messageWindow >= 10_000) {
        client.messageWindow = now;
        client.messages = 0;
      }
      if (++client.messages > 60) {
        socket.close(1008, 'message rate');
        this.remove(client);
        return;
      }
      this.onMessage(client, String(data));
    });
    socket.on('close', () => this.remove(client));
    socket.on('error', () => this.remove(client));
    this.start();
    const initial = this.feed.initial();
    if (initial) this.send(client, initial);
    else void this.tickAgents();
  }

  private remove(client: Client): void {
    client.watch = null;
    this.clients.delete(client);
    if (this.clients.size === 0) this.stop();
  }

  private start(): void {
    if (!this.agentsTimer) this.agentsTimer = setInterval(() => void this.tickAgents(), this.agentsMs);
    if (!this.watchTimer) this.watchTimer = setInterval(() => void this.tickWatch(), this.watchMs);
    if (!this.heartbeatTimer) this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatMs);
  }

  /** 会话被吊销或过期：立刻以 4401 关闭（不止在握手时检查）。 */
  private dropUnauthorized(): void {
    const verified = new Map<string | null, boolean>();
    for (const c of [...this.clients]) {
      let authorized = verified.get(c.token);
      if (authorized === undefined) {
        try { authorized = deviceForToken(c.token, this.d) !== null; } catch { authorized = false; }
        verified.set(c.token, authorized);
      }
      if (!authorized) {
        c.socket.close(4401, 'unauthorized');
        this.remove(c);
      }
    }
  }

  /** 手机突然断网时 TCP 可能很久才断：一个心跳周期内既没有 pong 也没有任何消息就终止连接。 */
  private heartbeat(): void {
    for (const c of [...this.clients]) {
      if (!c.alive) {
        c.socket.terminate();
        this.remove(c);
        continue;
      }
      c.alive = false;
      try {
        c.socket.ping();
      } catch {
        this.remove(c);
      }
    }
  }

  private stop(): void {
    if (this.agentsTimer) clearInterval(this.agentsTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.agentsTimer = null;
    this.watchTimer = null;
    this.heartbeatTimer = null;
    this.feed = new AgentFeed();
  }

  close(): void {
    this.unsubscribePending?.();
    for (const c of this.clients) c.socket.terminate();
    this.clients.clear();
    this.stop();
  }

  private broadcastPending(paneId: string, msg: PendingInputsMsg): void {
    const key = pendingKeyOf(msg);
    for (const c of this.clients) {
      const w = c.watch;
      if (!w || w.paneId !== paneId || w.terminal) continue;
      if (w.pendingKey === key) continue;
      w.pendingKey = key;
      this.send(c, msg);
    }
  }

  private send(client: Client, msg: ServerMsg | string): void {
    if (client.socket.readyState !== client.socket.OPEN) return;
    const payload = typeof msg === 'string' ? msg : JSON.stringify(msg);
    if (client.socket.bufferedAmount + Buffer.byteLength(payload) > MAX_BUFFERED_BYTES) {
      client.socket.terminate();
      this.remove(client);
      return;
    }
    client.socket.send(payload);
  }

  private onMessage(client: Client, raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
    const m = msg as { type?: unknown; paneId?: unknown; terminal?: unknown; viewport?: unknown; after?: unknown; transcriptId?: unknown; page?: unknown };
    if (m.type === 'ping') {
      this.send(client, { type: 'pong' });
      return;
    }
    if (m.type !== 'watch' || (m.paneId !== null && (typeof m.paneId !== 'string' || m.paneId.length > 128))) return;
    if (m.paneId === null) {
      client.watch = null;
      return;
    }
    const transcriptId = isIdentity(m.transcriptId) ? m.transcriptId : null;
    const after = typeof m.after === 'number' && Number.isSafeInteger(m.after) && m.after >= 0 ? m.after : null;
    const watch: Watch = {
      paneId: m.paneId,
      terminal: m.terminal === true,
      viewport: m.terminal === true && m.viewport === true,
      end: after === 0 || transcriptId ? after : null,
      transcriptId,
      page: shownPage(m.page),
      chat: null,
      cwd: null,
      checked: null,
      chatBusy: false,
      screenKey: null,
      activityKey: null,
      pendingKey: EMPTY_PENDING_KEY,
    };
    client.watch = watch;
    if (!watch.terminal && this.d.pending) {
      const snap = this.d.pending.snapshot(watch.paneId);
      if (snap.pending) {
        watch.pendingKey = pendingKeyOf(snap);
        this.send(client, snap);
      }
    }
  }

  private async tickAgents(): Promise<void> {
    if (this.agentsBusy) return;
    this.agentsBusy = true;
    try {
      if (this.clients.size === 0) return;
      const snapshot = await this.d.agents.list();
      if (this.clients.size === 0) return;
      const update = this.feed.update(snapshot);
      if (this.d.pending && snapshot.herdr === 'ok') {
        const liveIds = new Set(this.feed.agents.keys());
        this.d.pending.prune(liveIds);
        this.claudeQueue.prune(liveIds);
        const syncIds = new Set(this.d.pending.trackedPaneIds());
        for (const c of this.clients) {
          if (c.watch && !c.watch.terminal) syncIds.add(c.watch.paneId);
        }
        for (const paneId of syncIds) {
          const agent = this.feed.agents.get(paneId);
          const scope = this.d.agents.sessionScope(paneId);
          if (!agent || !scope) continue;
          this.d.pending.syncScope(paneId, { scopeKey: scope.scopeKey, agent: scope.agent, status: agent.status });
        }
      }
      if (!update) return;
      for (const c of this.clients) this.send(c, c.delta ? update : this.feed.initial()!);
    } catch (err) {
      // 下一轮再试；herdr 不可用不会走到这里（list 自己会报 unavailable），到这里的是意外
      (this.d.errorLog ?? errorLog).report('live agents', err);
    } finally {
      this.agentsBusy = false;
    }
  }

  private async tickWatch(): Promise<void> {
    this.dropUnauthorized();
    if (this.watchBusy) return;
    this.watchBusy = true;
    try {
      if ([...this.clients].some((c) => c.watch)) {
        await new WatchPoll(this.d, this.clients, this.feed, (c, msg) => this.send(c, msg), this.claudeQueue).run();
      }
    } finally {
      this.watchBusy = false;
    }
  }
}

export function liveRoutes(d: LiveDeps): FastifyPluginAsync {
  return async (app) => {
    const hub = new LiveHub(d);
    app.addHook('onClose', async () => hub.close());
    app.get(
      '/api/live',
      {
        websocket: true,
        preValidation: async (req, reply) => {
          if (req.headers.origin !== d.config.publicOrigin) return reply.code(403).send({ error: 'bad_origin' });
        },
      },
      (socket, req) => {
        const token = cookieFromHeader(req.headers.cookie);
        if (!deviceForToken(token, d)) {
          socket.close(4401, 'unauthorized');
          return;
        }
        const query = req.query as { delta?: string; compact?: string };
        hub.add(socket, token, query.delta === '1', query.compact === '1');
      },
    );
  };
}
