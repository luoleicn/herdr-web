// 实时推送：有手机连着时才轮询 herdr；只推变化。
import { stat } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';
import type WebSocket from 'ws';
import type { AgentsSnapshot, ClientMsg, ServerMsg } from '../../shared/types.js';
import type { Config } from '../config.js';
import type { AgentService } from '../agents/service.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import type { HerdrClient } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { readScreen } from '../screen.js';
import { FORMATS, readLatestTurn, type TranscriptFormat } from '../transcripts/paging.js';
import { verifySessionCookie } from '../http/guard.js';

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
  watch: { paneId: string; terminal: boolean } | null;
  chat: { path: string; fmt: TranscriptFormat; size: number } | null;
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

  add(socket: WebSocket): void {
    const client: Client = { socket, watch: null, chat: null, screenKey: null, gen: 0, alive: true };
    this.clients.add(client);
    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data) => {
      client.alive = true;
      void this.onMessage(client, String(data));
    });
    socket.on('close', () => this.remove(client));
    socket.on('error', () => this.remove(client));
    this.start();
    void this.d.agents
      .list()
      .then((snapshot) => {
        this.last = snapshot;
        this.lastJson = JSON.stringify(snapshot);
        this.send(client, { type: 'agents', snapshot });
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
    let msg: ClientMsg;
    try {
      msg = JSON.parse(raw) as ClientMsg;
    } catch {
      return;
    }
    if (msg.type === 'ping') {
      this.send(client, { type: 'pong' });
      return;
    }
    if (msg.type !== 'watch') return;
    const gen = ++client.gen;
    client.chat = null;
    client.screenKey = null;
    if (typeof msg.paneId !== 'string') {
      client.watch = null;
      return;
    }
    client.watch = { paneId: msg.paneId, terminal: msg.terminal === true };
    this.d.agents.markSeen(msg.paneId);
    try {
      const r = await this.d.agents.resolve(msg.paneId);
      if (gen !== client.gen || !r?.transcript.format) return;
      const size = (await stat(r.transcript.path)).size;
      if (gen === client.gen) client.chat = { path: r.transcript.path, fmt: FORMATS[r.transcript.format], size };
    } catch {
      // herdr 暂时不可用：下一轮列表推送会反映出来
    }
  }

  private async tickAgents(): Promise<void> {
    if (this.agentsBusy) return;
    this.agentsBusy = true;
    try {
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

  private async tickWatch(): Promise<void> {
    if (this.watchBusy) return;
    this.watchBusy = true;
    try {
      for (const c of this.clients) {
        const w = c.watch;
        if (!w) continue;
        const gen = c.gen;
        if (c.chat) {
          const size = (await stat(c.chat.path).catch(() => null))?.size;
          if (size !== undefined && size !== c.chat.size) {
            const turn = await readLatestTurn(c.chat.path, c.chat.fmt);
            if (gen === c.gen && c.chat) {
              c.chat.size = turn.size;
              this.send(c, { type: 'chat_upsert', paneId: w.paneId, items: turn.items });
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
        if (!verifySessionCookie(req.headers.cookie, d)) {
          socket.close(4401, 'unauthorized');
          return;
        }
        hub.add(socket);
      },
    );
  };
}
