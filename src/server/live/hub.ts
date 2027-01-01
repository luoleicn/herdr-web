// 实时推送：有手机连着时才轮询 herdr；只推变化。
import { AgentFeed } from './feed.js';
import { WatchPoll, type Client, type LiveSocket, type RemoteWatch, type Watch } from './watch.js';
import type { FastifyPluginAsync } from 'fastify';
import { TRANSCRIPT_REASONS, type AgentsSnapshot, type ServerMsg, type ShownPage } from '../../shared/types.js';
import { localId, machineOf, withMachine } from '../../shared/machines.js';
import type { Config } from '../config.js';
import type { AgentService } from '../agents/service.js';
import type { PendingInputTracker, PendingInputsMsg } from '../pending/tracker.js';
import { ClaudeQueueReader } from '../pending/claude-log.js';
import type { HerdrClient } from '../herdr/client.js';
import { isIdentity } from '../identity.js';
import { cookieFromHeader, deviceForToken, type SessionDeps } from '../http/guard.js';
import type { MachineFleet } from '../machines/fleet.js';
import { errorLog, type ErrorLog } from '../errlog.js';

export interface LiveDeps extends SessionDeps {
  agents: AgentService;
  pending?: PendingInputTracker;
  herdr: HerdrClient;
  config: Config;
  /** 远程机器；没有配置时省略。 */
  machines?: MachineFleet;
  intervals?: { agentsMs: number; watchMs: number; heartbeatMs?: number };
  errorLog?: ErrorLog;
}

const CLIENT_LIMIT = 16;
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** 拒绝之后隔多久断开：留时间让手机收到关闭码。 */
const REJECT_GRACE_MS = 1000;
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

  add(socket: LiveSocket, token: string | null, opts: { feed?: boolean } = {}): void {
    if (this.clients.size >= CLIENT_LIMIT) {
      socket.close(1013, 'client limit');
      return;
    }
    const client: Client = {
      socket,
      token,
      feed: opts.feed ?? true,
      watch: null,
      remote: null,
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
    if (!initial) void this.tickAgents();
    else if (client.feed) this.send(client, initial);
  }

  private remove(client: Client): void {
    this.dropRemote(client);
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
        rejectUnauthorized(c.socket);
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
    for (const c of this.clients) {
      this.dropRemote(c);
      c.socket.terminate();
    }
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
      this.dropRemote(client);
      return;
    }
    const machine = machineOf(m.paneId);
    if (machine && this.d.machines?.has(machine)) {
      this.watchRemote(client, machine, m as { paneId: string });
      return;
    }
    this.dropRemote(client);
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
      idleSince: null,
      suggestionAt: 0,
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

  private dropRemote(client: Client): void {
    client.remote?.relay?.close();
    client.remote = null;
  }

  private watchRemote(client: Client, machine: string, msg: { paneId: string }): void {
    client.watch = null;
    if (client.remote && client.remote.machine !== machine) this.dropRemote(client);
    const message = JSON.stringify({ ...msg, paneId: localId(msg.paneId) });
    const remote = client.remote ??= { machine, paneId: msg.paneId, message, relay: null, delivered: false };
    remote.paneId = msg.paneId;
    remote.message = message;
    remote.delivered = false;
    this.deliver(client, remote);
  }

  /** 把订阅送到远程机器。还没连上时先留着，tickWatch 里再试。 */
  private deliver(client: Client, remote: RemoteWatch): void {
    if (!remote.relay) {
      const device = deviceForToken(client.token, this.d);
      if (!device) return;
      const relay = this.d.machines!.live(remote.machine, device, (line) => this.fromMachine(client, remote, line), () => {
        if (remote.relay === relay) remote.relay = null;
      });
      if (!relay) return;
      remote.relay = relay;
    }
    remote.relay.send(remote.message);
    remote.delivered = true;
  }

  /** 远程机器推来的内容：窗格 ID 换回带机器名的再发给手机。列表由网关自己合并，不从这里转。 */
  private fromMachine(client: Client, remote: RemoteWatch, line: string): void {
    if (client.remote !== remote) return;
    let msg: { type?: unknown; paneId?: unknown; snapshot?: { paneId?: unknown } | null };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    if (msg.type === 'chat_upsert' || msg.type === 'chat_reset' || msg.type === 'activity' ||
        msg.type === 'suggestion' || msg.type === 'pending_inputs') {
      if (typeof msg.paneId !== 'string') return;
      msg.paneId = withMachine(remote.machine, msg.paneId);
    } else if (msg.type === 'screen') {
      if (typeof msg.snapshot?.paneId !== 'string') return;
      msg.snapshot.paneId = withMachine(remote.machine, msg.snapshot.paneId);
    } else return;
    this.send(client, JSON.stringify(msg));
  }

  /** 和远程机器的连接断过又恢复后，把没送到的订阅补上。 */
  private resumeRemotes(): void {
    for (const c of this.clients) {
      const remote = c.remote;
      if (!remote || remote.relay || !this.d.machines?.ready(remote.machine)) continue;
      if (remote.delivered) {
        // 断线期间手机的读取位置可能已经过时：让它重新加载，随后它会重新订阅
        c.remote = null;
        this.send(c, { type: 'chat_reset', paneId: remote.paneId });
      } else this.deliver(c, remote);
    }
  }

  private async snapshot(): Promise<AgentsSnapshot> {
    const local = this.d.agents.list();
    return this.d.machines ? this.d.machines.merge(local) : local;
  }

  private async tickAgents(): Promise<void> {
    if (this.agentsBusy) return;
    this.agentsBusy = true;
    try {
      if (this.clients.size === 0) return;
      const snapshot = await this.snapshot();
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
      for (const c of this.clients) if (c.feed) this.send(c, update);
    } catch (err) {
      // 下一轮再试；herdr 不可用不会走到这里（list 自己会报 unavailable），到这里的是意外
      (this.d.errorLog ?? errorLog).report('live agents', err);
    } finally {
      this.agentsBusy = false;
    }
  }

  private async tickWatch(): Promise<void> {
    this.dropUnauthorized();
    this.resumeRemotes();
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

/**
 * 没有登录或登录已失效：告知原因后不再读对方的数据，随即断开。
 * 单靠 close() 会等对方回应最多 30 秒，期间仍在解析收到的内容，没登录的人也就碰得到解析代码里的漏洞。
 */
function rejectUnauthorized(socket: LiveSocket): void {
  socket.close(4401, 'unauthorized');
  socket.pause();
  setTimeout(() => socket.terminate(), REJECT_GRACE_MS).unref();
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
          rejectUnauthorized(socket);
          return;
        }
        hub.add(socket, token);
      },
    );
  };
}
