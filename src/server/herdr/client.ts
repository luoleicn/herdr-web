import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { HerdrMethod } from './types.js';

export class HerdrError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HerdrError';
  }
}

export class HerdrUnavailableError extends Error {
  constructor(message: string, readonly possiblySent = false) {
    super(message);
    this.name = 'HerdrUnavailableError';
  }
}

/** herdr 本地 socket 客户端：每个请求一条连接，换行分隔 JSON。 */
export class HerdrClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(opts: { socketPath: string; timeoutMs?: number }) {
    this.socketPath = opts.socketPath;
    this.timeoutMs = opts.timeoutMs ?? 5000;
  }

  request<T>(method: HerdrMethod, params: Record<string, unknown>, opts: { timeoutMs?: number } = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      const sock = createConnection(this.socketPath);
      let buf = '';
      let bytes = 0;
      let settled = false;
      let sent = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new HerdrUnavailableError(`herdr ${method} timed out`, sent))),
        opts.timeoutMs ?? this.timeoutMs,
      );
      sock.setEncoding('utf8');
      sock.on('connect', () => {
        sent = true;
        sock.write(JSON.stringify({ id, method, params }) + '\n');
      });
      sock.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 4 * 1024 * 1024) {
          finish(() => reject(new HerdrUnavailableError('herdr response exceeded the size limit', sent)));
          return;
        }
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        finish(() => {
          let msg: { result?: unknown; error?: { code?: string; message?: string } };
          try {
            msg = JSON.parse(line);
          } catch {
            reject(new HerdrUnavailableError('herdr sent invalid JSON', sent));
            return;
          }
          if (!msg || typeof msg !== 'object' || (!msg.error && !Object.hasOwn(msg, 'result'))) {
            reject(new HerdrUnavailableError('herdr sent an incomplete reply', sent));
          } else if (msg.error) {
            reject(new HerdrError(msg.error.code ?? 'unknown', msg.error.message ?? ''));
          } else {
            resolve(msg.result as T);
          }
        });
      });
      sock.on('error', (e) => finish(() => reject(new HerdrUnavailableError(`herdr socket: ${e.message}`, sent))));
      sock.on('close', () => finish(() => reject(new HerdrUnavailableError('herdr closed connection', sent))));
    });
  }
}
