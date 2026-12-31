// 远程机器：按需连接，合并它们的 agent 列表，转发请求和实时订阅。
// 有手机在用时才连；断了按间隔重连；一段时间没人用就断开，远程机器上的助手进程随之退出。
import type { AgentsSnapshot, WorkspaceGroup } from '../../shared/types.js';
import { withMachine, type MachineState, type MachineStatus } from '../../shared/machines.js';
import type { MachineConfig } from '../config.js';
import { buildId } from './build.js';
import {
  MachineLink, MachineUnavailable, awaitReady, deviceHeader, http2Duplex, readBody, sshConnector,
  type Connector, type LinkRequest, type LinkResponse, type Transport,
} from './link.js';

const CONNECT_TIMEOUT_MS = 15_000;
/** 远程机器这么久答不出列表才算没响应。刚启动时要定位每个窗格的对话记录，第一次可能要好几秒。 */
const LIST_TIMEOUT_MS = 15_000;
/** 合并列表时最多等远程机器这么久，来不及就先用它上一次的结果：本机的列表不被慢的机器拖住。 */
const LIST_WAIT_MS = 1200;
const LIST_MAX_BYTES = 4 * 1024 * 1024;
const LIVE_LINE_MAX = 2 * 1024 * 1024;
const IDLE_CLOSE_MS = 180_000;
const IDLE_CHECK_MS = 30_000;
/** 连不上时的重试间隔，逐次拉长。 */
const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000];
/** 版本对不上要等人来更新，不必频繁重试。 */
const OUTDATED_RETRY_MS = 60_000;
/** 网关自己取列表时用的设备标识；助手进程只把它当作调用方的名字。 */
const GATEWAY_DEVICE = 'gateway';

export interface FleetOptions {
  machines: MachineConfig[];
  connector?: Connector;
  build?: string;
  now?: () => number;
  /** 测试可缩短。 */
  timing?: Partial<{ connectMs: number; listMs: number; listWaitMs: number; idleCloseMs: number; idleCheckMs: number; retryMs: number[] }>;
}

export interface LiveRelay {
  send(line: string): void;
  close(): void;
}

type Listed = { status: MachineStatus; groups: WorkspaceGroup[] };

/** 等 work 完成，但最多等 ms 毫秒。 */
function atMost(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function herdrState(herdr: unknown): MachineState {
  if (herdr === 'ok') return 'ok';
  return herdr === 'incompatible' ? 'herdr_incompatible' : 'herdr_unavailable';
}

class Machine {
  private link: MachineLink | null = null;
  /** 最近一次连接用的进程，连没连上都留着，用来看它的报错。 */
  private transport: Transport | null = null;
  private connecting: Promise<MachineLink> | null = null;
  /** 是网关自己因为没人用而断开的：不算连不上。 */
  private idled = false;
  /** 正在取列表；同一时间只取一次。 */
  private refreshing: Promise<void> | null = null;
  /** 最近一次取到的列表，只在状态为 ok 时有效。 */
  private groups: WorkspaceGroup[] = [];
  private failures = 0;
  private retryAt = 0;
  /** 还没连过时显示「连接中」。连不上之后一直显示原因，直到连上。 */
  private state: MachineState = 'connecting';
  usedAt = 0;

  constructor(readonly config: MachineConfig, private readonly fleet: FleetInternals) {}

  get name(): string {
    return this.config.name;
  }

  get ready(): boolean {
    return this.link?.open === true;
  }

  private failed(state: MachineState): void {
    this.state = state;
    const { retryMs } = this.fleet;
    const wait = state === 'outdated' ? OUTDATED_RETRY_MS : retryMs[Math.min(this.failures, retryMs.length - 1)]!;
    this.failures++;
    this.retryAt = this.fleet.now() + wait;
  }

  private async connect(): Promise<MachineLink> {
    const transport = this.fleet.connector(this.config, this.fleet.build);
    this.transport = transport;
    let reason: MachineState = 'unreachable';
    try {
      const { handshake, rest } = await awaitReady(transport.input, this.fleet.connectMs);
      if (handshake.state !== 'ready' || handshake.build !== this.fleet.build) {
        reason = 'outdated';
        throw new MachineUnavailable();
      }
      const link = new MachineLink(http2Duplex(rest, transport.output));
      this.link = link;
      this.failures = 0;
      this.retryAt = 0;
      this.idled = false;
      void link.closed.then(() => {
        transport.kill();
        if (this.link !== link) return;
        this.link = null;
        if (this.idled) {
          this.state = 'connecting';
          return;
        }
        this.state = 'unreachable';
        this.retryAt = this.fleet.now() + this.fleet.retryMs[0]!;
      });
      this.fleet.watchIdle();
      return link;
    } catch {
      transport.kill();
      this.failed(reason);
      throw new MachineUnavailable();
    }
  }

  /** wait 为 false 时不等连接：没连上就在后台开始连，这一次先按不可用处理。 */
  private ensure(wait: boolean): Promise<MachineLink> {
    if (this.link?.open) return Promise.resolve(this.link);
    if (!this.connecting) {
      if (this.fleet.closed || this.fleet.now() < this.retryAt) return Promise.reject(new MachineUnavailable());
      this.connecting = this.connect().finally(() => { this.connecting = null; });
      // 后台连接失败由状态体现，不需要有人接这个 Promise
      this.connecting.catch(() => {});
    }
    return wait ? this.connecting : Promise.reject(new MachineUnavailable());
  }

  async list(): Promise<Listed> {
    this.usedAt = this.fleet.now();
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = null; });
    await atMost(this.refreshing, this.fleet.listWaitMs);
    return { status: { name: this.name, state: this.state }, groups: this.state === 'ok' ? this.groups : [] };
  }

  private async refresh(): Promise<void> {
    let link: MachineLink;
    try {
      link = await this.ensure(false);
    } catch {
      return;
    }
    try {
      const res = await link.request({
        method: 'GET', path: '/herdr/api/agents', headers: deviceHeader(GATEWAY_DEVICE), timeoutMs: this.fleet.listMs,
      });
      const body = await readBody(res.body, LIST_MAX_BYTES);
      if (res.status !== 200) throw new Error('unexpected status');
      const snapshot = JSON.parse(body.toString('utf8')) as AgentsSnapshot;
      if (!Array.isArray(snapshot.groups)) throw new Error('unexpected shape');
      const name = this.name;
      this.groups = snapshot.groups.map((g): WorkspaceGroup => ({
        workspaceId: withMachine(name, g.workspaceId),
        label: g.label,
        machine: name,
        agents: g.agents.map((a) => ({ ...a, paneId: withMachine(name, a.paneId), workspaceId: withMachine(name, a.workspaceId) })),
      }));
      // 取列表期间连接断了的话，状态已经是连不上，不改回来
      if (this.link === link) this.state = herdrState(snapshot.herdr);
    } catch {
      // 一直没答复或答得不对：断开重连，比留着一条说不清状态的连接稳妥
      link.close();
      this.state = 'unreachable';
    }
  }

  async request(r: LinkRequest): Promise<LinkResponse> {
    this.usedAt = this.fleet.now();
    return (await this.ensure(true)).request(r);
  }

  live(device: string, onLine: (line: string) => void, onClose: () => void): LiveRelay | null {
    const stream = this.link?.live(deviceHeader(device));
    if (!stream) return null;
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (text: string) => {
      buffer += text;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line) onLine(line);
      }
      if (buffer.length > LIVE_LINE_MAX && !stream.destroyed && !stream.closed) stream.close();
    });
    stream.once('close', onClose);
    return {
      send: (line) => { if (!stream.destroyed && !stream.closed && !stream.writableEnded) stream.write(`${line}\n`); },
      close: () => { if (!stream.destroyed && !stream.closed) stream.close(); },
    };
  }

  /** 最近的 ssh 报错，命令行检查时用来说明为什么连不上。 */
  diagnostics(): string {
    return this.transport?.stderr() ?? '';
  }

  close(idle = false): void {
    this.idled = idle;
    this.link?.close();
    this.transport?.kill();
  }
}

interface FleetInternals {
  connector: Connector;
  build: string;
  now: () => number;
  connectMs: number;
  listMs: number;
  listWaitMs: number;
  retryMs: number[];
  closed: boolean;
  watchIdle(): void;
}

export class MachineFleet {
  private readonly machines: Machine[];
  private readonly internals: FleetInternals;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts: FleetOptions) {
    const now = opts.now ?? Date.now;
    const idleCloseMs = opts.timing?.idleCloseMs ?? IDLE_CLOSE_MS;
    const idleCheckMs = opts.timing?.idleCheckMs ?? IDLE_CHECK_MS;
    this.internals = {
      connector: opts.connector ?? sshConnector,
      build: opts.build ?? buildId(),
      now,
      connectMs: opts.timing?.connectMs ?? CONNECT_TIMEOUT_MS,
      listMs: opts.timing?.listMs ?? LIST_TIMEOUT_MS,
      listWaitMs: opts.timing?.listWaitMs ?? LIST_WAIT_MS,
      retryMs: opts.timing?.retryMs ?? RETRY_MS,
      closed: false,
      watchIdle: () => {
        if (this.idleTimer) return;
        this.idleTimer = setInterval(() => {
          let open = 0;
          for (const m of this.machines) {
            if (!m.ready) continue;
            if (now() - m.usedAt >= idleCloseMs) m.close(true);
            else open++;
          }
          if (open === 0 && this.idleTimer) {
            clearInterval(this.idleTimer);
            this.idleTimer = null;
          }
        }, idleCheckMs);
        this.idleTimer.unref();
      },
    };
    this.machines = opts.machines.map((config) => new Machine(config, this.internals));
  }

  get names(): string[] {
    return this.machines.map((m) => m.name);
  }

  has(name: string): boolean {
    return this.machines.some((m) => m.name === name);
  }

  private get(name: string): Machine {
    const machine = this.machines.find((m) => m.name === name);
    if (!machine) throw new MachineUnavailable();
    return machine;
  }

  /** 本机的列表后面接上各台远程机器的；连不上的机器没有 agent，只报告情况。 */
  async merge(local: Promise<AgentsSnapshot>): Promise<AgentsSnapshot> {
    const [own, remotes] = await Promise.all([local, Promise.all(this.machines.map((m) => m.list()))]);
    return {
      ...own,
      groups: [...own.groups, ...remotes.flatMap((r) => r.groups)],
      machines: remotes.map((r) => r.status),
    };
  }

  ready(name: string): boolean {
    return this.machines.some((m) => m.name === name && m.ready);
  }

  /** 把一个请求交给远程机器。没连上时先连，连不上抛 MachineUnavailable。 */
  request(name: string, r: LinkRequest): Promise<LinkResponse> {
    return this.get(name).request(r);
  }

  /** 打开一条实时通道；机器当前没连上时返回 null，由调用方稍后再试。 */
  live(name: string, device: string, onLine: (line: string) => void, onClose: () => void): LiveRelay | null {
    return this.machines.find((m) => m.name === name)?.live(device, onLine, onClose) ?? null;
  }

  diagnostics(name: string): string {
    return this.get(name).diagnostics();
  }

  close(): void {
    this.internals.closed = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    for (const m of this.machines) m.close();
  }
}

/** 手机看到的 agent 列表：本机的，加上配置的远程机器的。 */
export function listAgents(d: { agents: { list(): Promise<AgentsSnapshot> }; machines?: MachineFleet }): Promise<AgentsSnapshot> {
  const local = d.agents.list();
  return d.machines ? d.machines.merge(local) : local;
}
