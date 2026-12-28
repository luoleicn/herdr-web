// 远程机器上的助手进程：和网关是同一份程序，但没有登录、网页和监听端口。
// 网关通过 ssh 启动它。请求从标准输入进来，在进程内交给和网关相同的接口处理，回答写到标准输出。
// 登录已经由网关确认过，这里信任网关带来的设备标识；能连进来的只有能 ssh 到这台机器的人。
import { EventEmitter } from 'node:events';
import { constants, performServerHandshake, type IncomingHttpHeaders, type ServerHttp2Stream } from 'node:http2';
import { Duplex, PassThrough, type Readable, type Writable } from 'node:stream';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Config } from '../config.js';
import { buildApp } from '../http/app.js';
import { apiRoutes } from '../http/api-routes.js';
import { SESSION_COOKIE, type SessionDeps } from '../http/guard.js';
import { launchRoutes } from '../http/launch-routes.js';
import { uploadRoutes } from '../http/upload-routes.js';
import { LiveHub } from '../live/hub.js';
import type { LiveSocket } from '../live/watch.js';
import { workstationDeps } from '../main.js';
import { buildId } from './build.js';
import { DEVICE_HEADER, LIVE_PATH, READY_PREFIX, SESSION_WINDOW, STREAM_WINDOW, deviceFromHeader } from './link.js';

/** 原样交给接口的请求头。Cookie 和来源由这里重新填，手机的会话令牌不会传到远程机器。 */
const FORWARDED_HEADERS = [
  'content-type', 'content-length', 'x-herdr-agent', 'x-herdr-operation', 'x-herdr-compact', 'x-herdr-tool', 'x-herdr-upload-name',
];
const RETURNED_HEADERS = ['content-type', 'content-length'];
const LIVE_MESSAGE_MAX = 8192;

/**
 * 请求正文原样流给接口：附件边收边写盘，不在内存里攒。各接口自己的大小上限照常生效。
 * 网关中途取消（手机放弃上传）时 HTTP/2 的流只是关掉，不报错也不结束；
 * 这里把它变成一次读取出错，接口才知道不用再等，和手机直接断开时一样清理。
 */
function requestBody(stream: ServerHttp2Stream): Readable {
  const body = new PassThrough();
  stream.pipe(body);
  stream.once('close', () => {
    if (!stream.readableEnded) body.destroy(Object.assign(new Error('request aborted'), { code: 'ECONNRESET' }));
  });
  return body;
}

/** 网关转来的设备标识就是会话：不查本地的设备和会话记录。 */
export const trustedSessions: SessionDeps = {
  sessions: { verify: (token) => ({ deviceId: token }) },
  devices: { get: () => true },
};

/** 让实时连接的代码把一条 HTTP/2 流当作 WebSocket 用：每行一条消息。 */
class StreamSocket extends EventEmitter implements LiveSocket {
  readonly OPEN = 1;

  constructor(private readonly stream: ServerHttp2Stream) {
    super();
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (text: string) => {
      buffer += text;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line) this.emit('message', line);
      }
      if (buffer.length > LIVE_MESSAGE_MAX) this.terminate();
    });
    stream.on('error', () => {});
    stream.once('close', () => this.emit('close'));
  }

  get readyState(): number {
    return this.stream.destroyed || this.stream.writableEnded ? 3 : this.OPEN;
  }

  get bufferedAmount(): number {
    return this.stream.writableLength;
  }

  send(data: string): void {
    if (this.readyState === this.OPEN) this.stream.write(`${data}\n`);
  }

  close(): void {
    if (!this.stream.destroyed) this.stream.close();
  }

  terminate(): void {
    if (!this.stream.destroyed) this.stream.close(constants.NGHTTP2_CANCEL);
  }

  /** 连接是否还在由 ssh 和 HTTP/2 负责，这里直接算作已答复。 */
  ping(): void {
    queueMicrotask(() => this.emit('pong'));
  }
}

export interface Satellite {
  /** 网关断开后完成。 */
  closed: Promise<void>;
  close(): Promise<void>;
}

export interface SatelliteIO {
  input: Readable;
  output: Writable;
}

export async function startSatellite(config: Config, io: SatelliteIO, extra: { intervals?: { agentsMs: number; watchMs: number } } = {}): Promise<Satellite> {
  const deps = { ...workstationDeps(config), ...trustedSessions };
  const app: FastifyInstance = await buildApp({
    config,
    readiness: () => deps.agents.readiness(),
    plugins: [apiRoutes(deps), uploadRoutes(deps), launchRoutes(deps)],
  });
  await app.ready();
  const hub = new LiveHub({ ...deps, intervals: extra.intervals });
  const origin = new URL(config.publicOrigin);

  /** 答复一个不经接口处理的状态。流已经关掉时什么都不做。 */
  function answer(stream: ServerHttp2Stream, status: number): void {
    if (stream.destroyed || stream.headersSent) return;
    stream.respond({ ':status': status });
    stream.end();
  }

  async function handle(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): Promise<void> {
    stream.on('error', () => {});
    const method = String(headers[':method'] ?? 'GET');
    const path = String(headers[':path'] ?? '/');
    const device = deviceFromHeader(headers[DEVICE_HEADER]);
    if (!device) return answer(stream, 400);
    if (path === LIVE_PATH) {
      stream.respond({ ':status': 200 });
      hub.add(new StreamSocket(stream), device, { feed: false });
      return;
    }
    const forwarded: Record<string, string> = {
      host: origin.host, origin: origin.origin, cookie: `${SESSION_COOKIE}=${encodeURIComponent(device)}`,
    };
    for (const name of FORWARDED_HEADERS) {
      const value = headers[name];
      if (typeof value === 'string') forwarded[name] = value;
    }
    let payload: Readable | undefined;
    if (method === 'GET' || method === 'HEAD') stream.resume();
    else payload = requestBody(stream);
    const res = await app.inject({ method: method as HTTPMethods, url: path, headers: forwarded, payload, payloadAsStream: true });
    const body = res.stream();
    if (stream.destroyed) {
      body.destroy();
      return;
    }
    const out: Record<string, string | number> = { ':status': res.statusCode };
    for (const name of RETURNED_HEADERS) {
      const value = res.headers[name];
      if (value !== undefined) out[name] = String(value);
    }
    stream.respond(out);
    if (method === 'HEAD') {
      body.resume();
      stream.end();
    } else body.pipe(stream);
  }

  // 标记之后才是 HTTP/2：登录脚本在这之前写到标准输出的内容由网关丢掉
  io.output.write(`${READY_PREFIX}ready:${buildId()}\n`);
  const session = performServerHandshake(Duplex.from({ readable: io.input, writable: io.output }), { settings: { initialWindowSize: STREAM_WINDOW } });
  session.setLocalWindowSize(SESSION_WINDOW);
  session.on('error', () => {});
  // 流在答复途中被网关关掉时，respond 之类的调用会抛错：这个请求已经没人等了
  session.on('stream', (stream, headers) => void handle(stream, headers).catch(() => answer(stream, 500)));

  let closing: Promise<void> | null = null;
  const close = () => closing ??= (async () => {
    hub.close();
    if (!session.destroyed) session.destroy();
    await app.close();
  })();
  const closed = new Promise<void>((resolve) => session.once('close', () => resolve())).then(close);
  return { closed, close };
}
