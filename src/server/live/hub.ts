// 实时推送：有手机连着时才轮询 herdr；只推变化。
import type { FastifyPluginAsync } from 'fastify';
import type WebSocket from 'ws';
import type { AgentsSnapshot, ServerMsg } from '../../shared/types.js';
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

export interface LiveDeps {
  agents: AgentService;
  herdr: HerdrClient;
  config: Config;
  sessions: SessionStore;
  devices: DeviceStore;
  intervals?: { agentsMs: number; watchMs: number; heartbeatMs?: number };
}

interface Client {
  socket: WebSocket;
  token: string | null;
  watch: Watch | null;
  alive: boolean;
}

interface Watch {
  paneId: string;
  terminal: boolean;
  end: number | null;
  transcriptId: string | null;
  chat: Extract<TranscriptRef, { path: string }> | null;
  checked: { size: number; mtimeMs: number } | null;
  chatBusy: boolean;
  screenKey: string | null;
  activityKey: string | null;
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
    const client: Client = {
      socket,
      token,
      watch: null,
      alive: true,
    };
    this.clients.add(client);
    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data) => {
      client.alive = true;
      this.onMessage(client, String(data)).catch(() => undefined);
    });
    socket.on('close', () => this.remove(client));
    socket.on('error', () => this.remove(client));
    this.start();
    this.d.agents
      .list()
      .then((snapshot) => {
        const json = JSON.stringify(snapshot);
        this.last = snapshot;
        if (json !== this.lastJson) {
          // 有变化就推给所有人，避免已连接的客户端错过这次变化
          this.lastJson = json;
          for (const c of this.clients) this.send(c, { type: 'agents', snapshot });
        } else {
          this.send(client, { type: 'agents', snapshot });
        }
      })
      .catch(() => undefined);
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
    for (const c of [...this.clients]) {
      if (!deviceForToken(c.token, this.d)) {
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
    if (client.socket.readyState === client.socket.OPEN) client.socket.send(JSON.stringify(msg));
  }

  private async onMessage(client: Client, raw: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
    const m = msg as { type?: unknown; paneId?: unknown; terminal?: unknown; after?: unknown; transcriptId?: unknown };
    if (m.type === 'ping') {
      this.send(client, { type: 'pong' });
      return;
    }
    if (m.type !== 'watch' || (m.paneId !== null && typeof m.paneId !== 'string')) return;
    if (m.paneId === null) {
      client.watch = null;
      return;
    }
    const transcriptId = isIdentity(m.transcriptId) ? m.transcriptId : null;
    const after = typeof m.after === 'number' && Number.isSafeInteger(m.after) && m.after >= 0 ? m.after : null;
    const watch: Watch = {
      paneId: m.paneId,
      terminal: m.terminal === true,
      end: after === 0 || transcriptId ? after : null,
      transcriptId,
      chat: null,
      checked: null,
      chatBusy: false,
      screenKey: null,
      activityKey: null,
    };
    client.watch = watch;
    this.d.agents.markSeen(watch.paneId);
    await this.tickChat(client, watch);
  }

  private async tickAgents(): Promise<void> {
    if (this.agentsBusy) return;
    this.agentsBusy = true;
    try {
      this.dropUnauthorized();
      if (this.clients.size === 0) return;
      const snapshot = await this.d.agents.list();
      const json = JSON.stringify(snapshot);
      this.last = snapshot;
      if (json !== this.lastJson) {
        this.lastJson = json;
        for (const c of this.clients) this.send(c, { type: 'agents', snapshot });
      }
    } catch {
      // 忽略，下一轮再试
    } finally {
      this.agentsBusy = false;
    }
  }

  private statusOf(paneId: string): RawAgent['agent_status'] | null {
    for (const g of this.last?.groups ?? []) {
      const a = g.agents.find((x) => x.paneId === paneId);
      if (a) return a.status;
    }
    return null;
  }

  private resetChat(client: Client, watch: Watch): void {
    watch.end = null;
    this.send(client, { type: 'chat_reset', paneId: watch.paneId });
  }

  private async tickChat(client: Client, watch: Watch): Promise<void> {
    const after = watch.end;
    if (after === null || watch.chatBusy) return;
    watch.chatBusy = true;
    try {
      let ref = this.d.agents.cachedTranscript(watch.paneId);
      if (!watch.chat) ref = (await this.d.agents.resolve(watch.paneId))?.transcript;
      if (client.watch !== watch) return;
      if ((!ref && this.last?.herdr === 'ok' && !this.statusOf(watch.paneId)) || (ref && !ref.format)) {
        this.resetChat(client, watch);
        return;
      }
      const current = ref?.format ? ref : watch.chat;
      if (!current) return;
      const info = await transcriptState(current).catch(() => null);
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
      const delta = await readSince(current, FORMATS[current.format], after, info.transcriptId);
      if (client.watch !== watch) return;
      if (delta.reset) this.resetChat(client, watch);
      else {
        watch.checked = { size: info.size, mtimeMs: info.mtimeMs };
        watch.end = delta.end;
        if (delta.items.length > 0) this.send(client, { type: 'chat_upsert', paneId: watch.paneId, items: delta.items, end: delta.end });
      }
    } catch {
      // 读取期间文件变化或 herdr 暂时不可用时，下次轮询重试。
    } finally {
      watch.chatBusy = false;
    }
  }

  private async tickView(c: Client, w: Watch): Promise<void> {
    const status = this.statusOf(w.paneId);
    if (!w.terminal && status === 'working') {
      const activity = await readActivity(this.d.herdr, w.paneId).catch(() => null);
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
      const snap = await readScreen(this.d.herdr, raw).catch(() => null);
      const key = snap ? `${snap.revision}|${status}|${snap.dialog ? JSON.stringify(snap.dialog) : ''}` : null;
      if (snap && c.watch === w && key !== w.screenKey) {
        w.screenKey = key;
        this.send(c, { type: 'screen', snapshot: snap });
      }
    }
  }

  private async tickClient(c: Client): Promise<void> {
    const watch = c.watch;
    if (watch) await Promise.all([this.tickChat(c, watch), this.tickView(c, watch)]);
  }

  private async tickWatch(): Promise<void> {
    if (this.watchBusy) return;
    this.watchBusy = true;
    try {
      for (const c of this.clients) {
        try {
          await this.tickClient(c);
        } catch {
          // 单个客户端出错（文件被删、herdr 抖动）不影响其他客户端，也不能让进程崩溃
        }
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
