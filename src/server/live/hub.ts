// 实时推送：有手机连着时才轮询 herdr；只推变化。
import { stat } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';
import type WebSocket from 'ws';
import type { AgentsSnapshot, ChatItem, ServerMsg } from '../../shared/types.js';
import type { Config } from '../config.js';
import type { AgentService } from '../agents/service.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import type { HerdrClient } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { readScreen } from '../screen.js';
import { FORMATS, readLatestTurn, type TranscriptFormat } from '../transcripts/paging.js';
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
  watch: { paneId: string; terminal: boolean } | null;
  chat: { path: string; fmt: TranscriptFormat; size: number } | null;
  /** 已推送给这个客户端的条目：id → JSON，用来只推新增或变化的条目。 */
  sent: Map<string, string>;
  screenKey: string | null;
  gen: number;
  alive: boolean;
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
      chat: null,
      sent: new Map(),
      screenKey: null,
      gen: 0,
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

  /** 只推这个客户端还没有、或内容变了的条目。 */
  private pushChat(client: Client, paneId: string, items: ChatItem[]): void {
    const changed: ChatItem[] = [];
    for (const it of items) {
      const json = JSON.stringify(it);
      if (client.sent.get(it.id) !== json) {
        client.sent.set(it.id, json);
        changed.push(it);
      }
    }
    if (changed.length > 0) this.send(client, { type: 'chat_upsert', paneId, items: changed });
  }

  private async onMessage(client: Client, raw: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
    const m = msg as { type?: unknown; paneId?: unknown; terminal?: unknown };
    if (m.type === 'ping') {
      this.send(client, { type: 'pong' });
      return;
    }
    if (m.type !== 'watch' || (m.paneId !== null && typeof m.paneId !== 'string')) return;
    const gen = ++client.gen;
    client.chat = null;
    client.screenKey = null;
    client.sent = new Map();
    if (m.paneId === null) {
      client.watch = null;
      return;
    }
    const paneId = m.paneId;
    client.watch = { paneId, terminal: m.terminal === true };
    try {
      this.d.agents.markSeen(paneId);
      const r = await this.d.agents.resolve(paneId);
      if (gen !== client.gen || !r?.transcript.format) return;
      const fmt = FORMATS[r.transcript.format];
      const turn = await readLatestTurn(r.transcript.path, fmt);
      if (gen !== client.gen) return;
      client.chat = { path: r.transcript.path, fmt, size: turn.size };
      // 立即推一次最近一轮：重连或从后台回来时补上离开期间的变化。
      this.pushChat(client, paneId, turn.items);
    } catch {
      // herdr 暂时不可用或文件读不到：下一轮再说
    }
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

  private async tickClient(c: Client): Promise<void> {
    const w = c.watch;
    if (!w) return;
    const gen = c.gen;
    if (c.chat) {
      const size = (await stat(c.chat.path).catch(() => null))?.size;
      if (size !== undefined && size !== c.chat.size) {
        const turn = await readLatestTurn(c.chat.path, c.chat.fmt);
        if (gen === c.gen && c.chat) {
          c.chat.size = turn.size;
          this.pushChat(c, w.paneId, turn.items);
        }
      }
    }
    const status = this.statusOf(w.paneId);
    if (status && (w.terminal || status === 'blocked')) {
      const raw = { pane_id: w.paneId, agent_status: status } as RawAgent;
      const snap = await readScreen(this.d.herdr, raw).catch(() => null);
      const key = snap ? `${snap.revision}|${status}|${snap.dialog ? JSON.stringify(snap.dialog) : ''}` : null;
      if (snap && gen === c.gen && key !== c.screenKey) {
        c.screenKey = key;
        this.send(c, { type: 'screen', snapshot: snap });
      }
    }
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
