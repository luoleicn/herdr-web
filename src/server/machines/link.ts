// 网关到远程机器助手进程的连接：在 ssh 的标准输入输出上跑 HTTP/2。
// 远程机器不用开端口，也不依赖 ssh 转发；多个请求和实时通道共用这一条连接，流量控制由 HTTP/2 负责。
import { spawn } from 'node:child_process';
import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2';
import { Duplex, PassThrough, type Readable, type Writable } from 'node:stream';
import type { MachineConfig } from '../config.js';
import { BUILD_ID } from './build.js';

/** 助手进程启动后在标准输出打的第一行：herdr-web-satellite:ready:<版本标识>。 */
export const READY_PREFIX = 'herdr-web-satellite:';
export const LIVE_PATH = '/__live';
/** 网关已经确认过登录的设备标识，随每个请求带给助手进程。 */
export const DEVICE_HEADER = 'x-herdr-device';

/**
 * 网关转给助手进程、助手进程再交给接口的请求头。两边用同一份：新接口用到新的请求头时只改这里。
 * Cookie 和来源不在其中，由助手进程重新填，手机的会话令牌不会传到远程机器。
 */
export const FORWARDED_HEADERS = [
  'content-type', 'content-length', 'x-herdr-agent', 'x-herdr-operation', 'x-herdr-compact', 'x-herdr-tool', 'x-herdr-message',
  'x-herdr-upload-name',
];

/** 设备标识可能含有请求头里放不了的字符，按 URL 编码传。 */
export function deviceHeader(device: string): Record<string, string> {
  return { [DEVICE_HEADER]: encodeURIComponent(device) };
}

export function deviceFromHeader(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return decodeURIComponent(value) || null;
  } catch {
    return null;
  }
}
/** 远程机器上存放助手程序的目录，相对家目录；ssh 执行命令时就在家目录。 */
export const SATELLITE_DIR = '.local/share/herdr-web-satellite';

/**
 * HTTP/2 默认每条流和整条连接各只有 64 KiB 的窗口，每传这么多就要等对方确认一次，
 * 机器之间有延迟时附件和图片会很慢。两端都放宽；同时在途的数据仍然有上限。
 */
export const STREAM_WINDOW = 2 * 1024 * 1024;
export const SESSION_WINDOW = 8 * 1024 * 1024;

const MAX_PREAMBLE_BYTES = 64 * 1024;
const MAX_STDERR_CHARS = 2000;

/** 没有连上远程机器：请求没有发出，可以放心重试。 */
export class MachineUnavailable extends Error {
  constructor() {
    super('machine unavailable');
    this.name = 'MachineUnavailable';
  }
}

/** 请求已经发出，但没等到回答：远程机器上可能做了，也可能没做。 */
export class MachineLost extends Error {
  constructor() {
    super('machine connection lost');
    this.name = 'MachineLost';
  }
}

export type Handshake = { state: 'ready'; build: string } | { state: 'missing' };

/**
 * 等助手进程的第一行标记。登录脚本可能先往标准输出写东西，标记之前的内容全部丢掉；
 * 标记之后的字节原样交给 HTTP/2。
 */
export function awaitReady(input: Readable, timeoutMs: number): Promise<{ handshake: Handshake; rest: Readable }> {
  return new Promise((resolve, reject) => {
    let seen = Buffer.alloc(0);
    const cleanup = () => {
      clearTimeout(timer);
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      input.off('error', onEnd);
    };
    const fail = () => {
      cleanup();
      reject(new MachineUnavailable());
    };
    const onEnd = () => fail();
    const timer = setTimeout(fail, timeoutMs);
    const onData = (chunk: Buffer) => {
      seen = Buffer.concat([seen, chunk]);
      const at = seen.indexOf(READY_PREFIX);
      const end = at < 0 ? -1 : seen.indexOf('\n', at);
      if (end < 0) {
        if (seen.length > MAX_PREAMBLE_BYTES) fail();
        return;
      }
      const [word, build] = seen.subarray(at + READY_PREFIX.length, end).toString('latin1').trim().split(':');
      const handshake: Handshake | null = word === 'missing' ? { state: 'missing' }
        : word === 'ready' && build !== undefined && BUILD_ID.test(build) ? { state: 'ready', build } : null;
      if (!handshake) return fail();
      cleanup();
      const rest = new PassThrough();
      rest.write(seen.subarray(end + 1));
      input.pipe(rest);
      resolve({ handshake, rest });
    };
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('close', onEnd);
    input.once('error', onEnd);
  });
}

export interface LinkRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | Readable;
  /** 这么久没有任何数据往来就放弃。 */
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface LinkResponse {
  status: number;
  headers: Record<string, string>;
  body: Readable;
}

/** 读完回答的正文。中途断开或超过上限时按结果未知处理。 */
export function readBody(body: Readable, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = () => {
      if (done) return;
      done = true;
      body.destroy();
      reject(new MachineLost());
    };
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) fail();
      else chunks.push(chunk);
    });
    body.once('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    body.once('error', fail);
    body.once('close', fail);
  });
}

/**
 * 把双向管道包装成交给 HTTP/2 的 Duplex。
 * Node 的 JSStreamSocket 在底层流触发 end 时会按 allowHalfOpen=false 发起 doShutdown；
 * 在对端关闭（例如 ssh 退出）到 shutdown 完成期间，HTTP/2 会话和流还没有标为关闭，
 * 此时写任何帧（包括 stream.close 发 RST_STREAM 或 session.destroy 发 GOAWAY）都会触发
 * JSStreamSocket.doWrite 里的内部断言并直接终止进程。
 * 这里在可读端结束并排空已缓冲字节后直接 destroy，走 doClose 路径，不进入半关闭窗口。
 */
export function http2Duplex(readable: Readable, writable: Writable): Duplex {
  let readableEnded = readable.readableEnded;
  let reading = false;
  let waitReadable = false;
  let onDrain: ((err?: Error | null) => void) | null = null;
  let onFinish: ((err?: Error | null) => void) | null = null;

  const flushPending = (err?: Error | null) => {
    if (onDrain) {
      const cb = onDrain;
      onDrain = null;
      cb(err ?? new Error('stream closed'));
    }
    if (onFinish) {
      const cb = onFinish;
      onFinish = null;
      cb(err ?? undefined);
    }
  };

  const maybeDestroyAfterEnd = () => {
    if (!reading && readableEnded && !d.destroyed && d.readableLength === 0 && (readable.readableLength === 0 || readable.destroyed)) {
      d.destroy();
    }
  };

  const pump = () => {
    if (reading) return;
    reading = true;
    try {
      while (!d.destroyed) {
        const chunk = readable.read() as Buffer | null;
        if (chunk === null) {
          if (!readableEnded) waitReadable = true;
          break;
        }
        if (!d.push(chunk)) break;
      }
    } finally {
      reading = false;
    }
    maybeDestroyAfterEnd();
  };

  const d = new Duplex({
    read() {
      pump();
    },
    write(chunk, encoding, cb) {
      if (d.destroyed || writable.destroyed || writable.writableEnded) {
        cb(new Error('stream closed'));
        return;
      }
      if (writable.write(chunk, encoding)) cb();
      else if (d.destroyed) cb(new Error('stream closed'));
      else onDrain = cb;
    },
    final(cb) {
      if (d.destroyed || writable.destroyed || writable.writableFinished) {
        cb();
        return;
      }
      onFinish = cb;
      writable.end();
    },
    destroy(err, cb) {
      waitReadable = false;
      flushPending(err);
      readable.off('readable', handleReadable);
      readable.off('end', handleReadableEnd);
      readable.off('close', handleReadableEnd);
      readable.off('error', handleError);
      writable.off('drain', handleDrain);
      writable.off('finish', handleFinish);
      writable.off('close', handleWritableClose);
      writable.off('error', handleError);
      if (!readable.destroyed) readable.destroy();
      if (!writable.destroyed) writable.destroy();
      cb(err);
    },
  });

  const handleReadable = () => {
    if (!waitReadable) return;
    waitReadable = false;
    pump();
  };
  const handleReadableEnd = () => {
    readableEnded = true;
    handleReadable();
    maybeDestroyAfterEnd();
  };
  const handleDrain = () => {
    const cb = onDrain;
    if (cb) {
      onDrain = null;
      cb();
    }
  };
  const handleFinish = () => {
    const cb = onFinish;
    if (cb) {
      onFinish = null;
      cb();
    }
  };
  const handleWritableClose = () => {
    flushPending();
    if (!d.destroyed) d.destroy();
  };
  const handleError = (err: Error) => {
    flushPending(err);
    if (!d.destroyed) d.destroy(err);
  };

  readable.on('readable', handleReadable);
  readable.once('end', handleReadableEnd);
  readable.once('close', handleReadableEnd);
  readable.once('error', handleError);
  writable.on('drain', handleDrain);
  writable.once('finish', handleFinish);
  writable.once('close', handleWritableClose);
  writable.once('error', handleError);

  if (readable.destroyed || writable.destroyed) d.destroy();
  else maybeDestroyAfterEnd();
  return d;
}

export class MachineLink {
  private readonly session: ClientHttp2Session;
  readonly closed: Promise<void>;

  constructor(duplex: Duplex) {
    this.session = connect('http://satellite', { createConnection: () => duplex, settings: { initialWindowSize: STREAM_WINDOW } });
    this.session.once('connect', () => this.session.setLocalWindowSize(SESSION_WINDOW));
    // 出错后总会跟着 close，在那里统一处理
    this.session.on('error', () => {});
    this.closed = new Promise((resolve) => this.session.once('close', () => resolve()));
  }

  get open(): boolean {
    return !this.session.closed && !this.session.destroyed;
  }

  request(r: LinkRequest): Promise<LinkResponse> {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new MachineUnavailable());
      let stream: ClientHttp2Stream;
      try {
        stream = this.session.request({ ':method': r.method, ':path': r.path, ...r.headers }, { endStream: r.body === undefined });
      } catch {
        return reject(new MachineUnavailable());
      }
      let answered = false;
      const abort = () => {
        if (!stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_CANCEL);
        if (answered) return;
        answered = true;
        reject(new MachineLost());
      };
      stream.setTimeout(r.timeoutMs, abort);
      stream.on('error', abort);
      stream.once('close', abort);
      stream.once('response', (headers) => {
        if (answered) return;
        answered = true;
        const plain: Record<string, string> = {};
        for (const [name, value] of Object.entries(headers)) {
          if (!name.startsWith(':') && typeof value === 'string') plain[name] = value;
        }
        // 正文交出去的是一条只读的流：HTTP/2 的流两个方向都有，直接拿去答复手机会被当成提前断开
        const body = new PassThrough();
        stream.pipe(body);
        stream.once('close', () => { if (!stream.readableEnded) body.destroy(new MachineLost()); });
        // 读的一方不要了（手机断开、正文超过上限）：远程机器那边也不用再发
        body.once('close', () => { if (!stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_CANCEL); });
        resolve({ status: Number(headers[':status']), headers: plain, body });
      });
      r.signal?.addEventListener('abort', abort, { once: true });
      if (r.body === undefined) return;
      if (Buffer.isBuffer(r.body)) {
        stream.end(r.body);
        return;
      }
      r.body.once('error', abort);
      r.body.pipe(stream);
    });
  }

  /** 实时通道：两个方向都是每行一条 JSON，关掉这条流就是取消订阅。 */
  live(headers: Record<string, string>): ClientHttp2Stream | null {
    if (!this.open) return null;
    try {
      const stream = this.session.request({ ':method': 'POST', ':path': LIVE_PATH, ...headers });
      stream.on('error', () => {});
      return stream;
    } catch {
      return null;
    }
  }

  close(): void {
    this.session.destroy();
  }
}

/** 一条到助手进程的字节流，以及背后的进程。 */
export interface Transport {
  /** 助手进程写出来的。 */
  input: Readable;
  /** 写给助手进程的。 */
  output: Writable;
  /** ssh 和助手进程最近的报错，只在命令行检查时显示。 */
  stderr(): string;
  kill(): void;
}

export type Connector = (machine: MachineConfig, build: string) => Transport;

/**
 * 在远程机器上要执行的命令：让启动脚本运行指定版本的助手程序。
 * 从没装过的机器上没有启动脚本，这时也打出「没装」的标记，网关据此提示去安装，而不是笼统地说连不上。
 * 外面套一层 sh：登录 shell 不一定是 POSIX 的。
 */
export function satelliteCommand(build: string): string {
  if (!BUILD_ID.test(build)) throw new Error('invalid build id');
  const run = `${SATELLITE_DIR}/run`;
  return `sh -c 'if [ -x ${run} ]; then exec ${run} ${build}; else printf "${READY_PREFIX}missing\\n"; fi'`;
}

export function sshArgs(machine: MachineConfig, command: string): string[] {
  return [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'Compression=yes', '--', machine.ssh, command,
  ];
}

export const sshConnector: Connector = (machine, build) => {
  const child = spawn('ssh', sshArgs(machine, satelliteCommand(build)), { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = '';
  let partial = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    errors = (errors + text).slice(-MAX_STDERR_CHARS);
    // 助手进程自己的出错记录（已脱敏、已限流）转到网关的日志里，注明是哪台机器；ssh 的其他输出不进日志
    const lines = (partial + text).split('\n');
    partial = (lines.pop() ?? '').slice(-MAX_STDERR_CHARS);
    for (const line of lines) {
      if (line.startsWith('herdr-web: ')) process.stderr.write(`herdr-web: [${machine.name}] ${line.slice('herdr-web: '.length)}\n`);
    }
  });
  // ssh 没装或起不来：按连接断开处理
  child.on('error', () => {
    child.stdout.destroy();
    child.stdin.destroy();
  });
  child.stdin.on('error', () => {});
  return {
    input: child.stdout,
    output: child.stdin,
    stderr: () => errors,
    kill: () => { child.kill(); },
  };
};
