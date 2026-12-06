// 实时推送：有手机连着时才轮询 herdr；只推变化。
import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type WebSocket from 'ws';
import type { AgentsSnapshot, ScreenSnapshot, ServerMsg } from '../../shared/types.js';
import type { Config } from '../config.js';
import type { AgentService } from '../agents/service.js';
import type { TranscriptRef } from '../agents/locate.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import type { HerdrClient } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { readActivity } from '../activity.js';
import { readScreen } from '../screen.js';
import { FORMATS, readSince } from '../transcripts/paging.js';
import { transcriptState } from '../transcripts/file.js';
import { isIdentity } from '../identity.js';
import { cookieFromHeader, deviceForToken } from '../http/guard.js';
import { errorLog, type ErrorLog } from '../errlog.js';

export interface LiveDeps {
  agents: AgentService;
  herdr: HerdrClient;
  config: Config;
  sessions: SessionStore;
  devices: DeviceStore;
  intervals?: { agentsMs: number; watchMs: number; heartbeatMs?: number };
  errorLog?: ErrorLog;
}

interface Client {
  socket: WebSocket;
  token: string | null;
  watch: Watch | null;
  alive: boolean;
  messages: number;
  messageWindow: number;
}

const CLIENT_LIMIT = 16;
const WATCH_CONCURRENCY = 4;
const MAX_BUFFERED_BYTES = 1024 * 1024;

function sharedRead<T>(reads: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  const existing = reads.get(key);
  if (existing) return existing;
  const pending = read();
  reads.set(key, pending);
  return pending;
}

interface WatchReads {
  resolve: Map<string, ReturnType<AgentService['resolve']>>;
  file: Map<string, ReturnType<typeof transcriptState>>;
  delta: Map<string, ReturnType<typeof readSince>>;
  activity: Map<string, ReturnType<typeof readActivity>>;
  screen: Map<string, Promise<{ snapshot: ScreenSnapshot; key: string }>>;
}

interface Watch {
  paneId: string;
  terminal: boolean;
  viewport: boolean;
  end: number | null;
  transcriptId: string | null;
  chat: Extract<TranscriptRef, { path: string }> | null;
  checked: { size: number; mtimeMs: number } | null;
  chatBusy: boolean;
  screenKey: string | null;
  activityKey: string | null;
  seen: boolean;
}

export class LiveHub {
  private readonly clients = new Set<Client>();
  private agentsTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastJson: string | null = null;
  private last: AgentsSnapshot | null = null;
  private agentsBusy = false;
  private watchBusy = false;
  private readonly agentsMs: number;
  private readonly watchMs: number;
  private readonly heartbeatMs: number;

  constructor(private readonly d: LiveDeps) {
    this.agentsMs = d.intervals?.agentsMs ?? 1500;
    this.watchMs = d.intervals?.watchMs ?? 1000;
    this.heartbeatMs = d.intervals?.heartbeatMs ?? 30_000;
  }

  add(socket: WebSocket, token: string | null): void {
    if (this.clients.size >= CLIENT_LIMIT) {
      socket.close(1013, 'client limit');
      return;
    }
    const client: Client = {
      socket,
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
    if (this.last) this.send(client, { type: 'agents', snapshot: this.last });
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
    this.lastJson = null;
    this.last = null;
  }

  close(): void {
    for (const c of this.clients) c.socket.terminate();
    this.clients.clear();
    this.stop();
  }

  private send(client: Client, msg: ServerMsg): void {
    if (client.socket.readyState !== client.socket.OPEN) return;
    const payload = JSON.stringify(msg);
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
    const m = msg as { type?: unknown; paneId?: unknown; terminal?: unknown; viewport?: unknown; after?: unknown; transcriptId?: unknown };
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
      chat: null,
      checked: null,
      chatBusy: false,
      screenKey: null,
      activityKey: null,
      seen: false,
    };
    client.watch = watch;
  }

  private async tickAgents(): Promise<void> {
    if (this.agentsBusy) return;
    this.agentsBusy = true;
    try {
      if (this.clients.size === 0) return;
      const snapshot = await this.d.agents.list();
      if (this.clients.size === 0) return;
      const json = JSON.stringify(snapshot);
      this.last = snapshot;
      if (json !== this.lastJson) {
        this.lastJson = json;
        for (const c of this.clients) this.send(c, { type: 'agents', snapshot });
      }
    } catch (err) {
      // 下一轮再试；herdr 不可用不会走到这里（list 自己会报 unavailable），到这里的是意外
      (this.d.errorLog ?? errorLog).report('live agents', err);
    } finally {
      this.agentsBusy = false;
    }
  }

  private agentOf(paneId: string) {
    for (const g of this.last?.groups ?? []) {
      const a = g.agents.find((x) => x.paneId === paneId);
      if (a) return a;
    }
    return null;
  }

  private statusOf(paneId: string): RawAgent['agent_status'] | null {
    return this.agentOf(paneId)?.status ?? null;
  }

  private resetChat(client: Client, watch: Watch): void {
    watch.end = null;
    this.send(client, { type: 'chat_reset', paneId: watch.paneId });
  }

  private async tickChat(client: Client, watch: Watch, reads: WatchReads): Promise<void> {
    const after = watch.end;
    if (after === null || watch.chatBusy) return;
    watch.chatBusy = true;
    try {
      let ref = this.d.agents.cachedTranscript(watch.paneId);
      let cwd = this.agentOf(watch.paneId)?.cwd;
      if (!watch.chat) {
        const target = await sharedRead(reads.resolve, watch.paneId, () => this.d.agents.resolve(watch.paneId));
        ref = target?.transcript;
        cwd = target?.raw.cwd ?? cwd;
      }
      if (client.watch !== watch) return;
      if ((!ref && this.last?.herdr === 'ok' && !this.statusOf(watch.paneId)) || (ref && !ref.format)) {
        this.resetChat(client, watch);
        return;
      }
      const current = ref?.format ? ref : watch.chat;
      if (!current) return;
      const fileKey = JSON.stringify([current.root, current.path]);
      const info = await sharedRead(reads.file, fileKey, () => transcriptState(current)).catch(() => null);
      if (client.watch !== watch) return;
      if (!info || (watch.transcriptId !== null && info.transcriptId !== watch.transcriptId)) {
        this.resetChat(client, watch);
        return;
      }
      watch.chat = current;
      watch.transcriptId = info.transcriptId;
      if (info.size === after) return;
      const { checked } = watch;
      if (checked?.size === info.size && checked.mtimeMs === info.mtimeMs) return;
      const images = cwd === undefined ? undefined : { paneId: watch.paneId, cwd, format: current.format, uploadRoot: this.d.config.paths.uploadDir };
      const deltaKey = JSON.stringify([current.format, fileKey, info.transcriptId, after, images]);
      const delta = await sharedRead(reads.delta, deltaKey, () => readSince(current, FORMATS[current.format], after, info.transcriptId, images));
      if (client.watch !== watch) return;
      if (delta.reset) this.resetChat(client, watch);
      else {
        watch.checked = { size: info.size, mtimeMs: info.mtimeMs };
        watch.end = delta.end;
        if (delta.items.length > 0) this.send(client, { type: 'chat_upsert', paneId: watch.paneId, items: delta.items, end: delta.end });
      }
    } catch (err) {
      // 读取期间文件变化或 herdr 暂时不可用时，下次轮询重试
      (this.d.errorLog ?? errorLog).report('live chat', err);
    } finally {
      watch.chatBusy = false;
    }
  }

  private async tickView(c: Client, w: Watch, reads: WatchReads): Promise<void> {
    const status = this.statusOf(w.paneId);
    if (!w.terminal && status === 'working') {
      const activity = await sharedRead(reads.activity, w.paneId, () => readActivity(this.d.herdr, w.paneId)).catch(() => null);
      const key = activity ? JSON.stringify(activity) : null;
      if (activity && c.watch === w && key !== w.activityKey) {
        w.activityKey = key;
        this.send(c, { type: 'activity', paneId: w.paneId, activity });
      }
    } else if (w.activityKey !== null) {
      w.activityKey = null;
      this.send(c, { type: 'activity', paneId: w.paneId, activity: null });
    }
    if (status && (w.terminal || status === 'blocked')) {
      const raw = { pane_id: w.paneId, agent_status: status } as RawAgent;
      const frame = await sharedRead(reads.screen, `${w.paneId}|${status}|${w.viewport}`, async () => {
        const snapshot = await readScreen(this.d.herdr, raw, w.viewport);
        // Herdr can redraw a menu without changing the pane revision.
        const digest = createHash('sha256').update(snapshot.text).digest('base64url');
        const key = `${snapshot.revision}|${status}|${digest}|${JSON.stringify(snapshot.dialog)}`;
        return { snapshot, key };
      }).catch(() => null);
      if (frame && c.watch === w && frame.key !== w.screenKey) {
        w.screenKey = frame.key;
        this.send(c, { type: 'screen', snapshot: frame.snapshot });
      }
    }
  }

  private async tickClient(c: Client, reads: WatchReads): Promise<void> {
    const watch = c.watch;
    if (!watch || !this.clients.has(c)) return;
    if (!watch.seen && this.statusOf(watch.paneId)) {
      watch.seen = true;
      try { this.d.agents.markSeen(watch.paneId); } catch { /* Read receipts must not interrupt live updates. */ }
    }
    await Promise.allSettled([this.tickChat(c, watch, reads), this.tickView(c, watch, reads)]);
  }

  private async tickWatch(): Promise<void> {
    this.dropUnauthorized();
    if (this.watchBusy) return;
    this.watchBusy = true;
    try {
      const reads: WatchReads = { resolve: new Map(), file: new Map(), delta: new Map(), activity: new Map(), screen: new Map() };
      const clients = [...this.clients];
      for (let i = 0; i < clients.length; i += WATCH_CONCURRENCY) {
        await Promise.allSettled(clients.slice(i, i + WATCH_CONCURRENCY).map((c) => this.tickClient(c, reads)));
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
        hub.add(socket, token);
      },
    );
  };
}
