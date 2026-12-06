import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Handler = (params: any) => unknown;

export interface FakeHerdr {
  socketPath: string;
  calls: Array<{ method: string; params: any }>;
  /** 测试用：把每个响应拆成两次写出。 */
  splitResponses: boolean;
  setHandler(method: string, fn: Handler): void;
  close(): Promise<void>;
}

/** 假 herdr：unix socket 上的换行 JSON 服务。handler 返回 {error:{code,message}} 时按错误响应发回。 */
export async function startFakeHerdr(handlers: Record<string, Handler>, socketPath?: string): Promise<FakeHerdr> {
  const path = socketPath ?? join(mkdtempSync(join(tmpdir(), 'fake-herdr-')), 'herdr.sock');
  const table = new Map(Object.entries(handlers));
  const sockets = new Set<Socket>();
  const fake: FakeHerdr = {
    socketPath: path,
    calls: [],
    splitResponses: false,
    setHandler: (m, fn) => void table.set(m, fn),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    // Timeout tests may release a delayed response after the client has closed its socket.
    sock.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ECONNRESET') throw error;
    });
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', async (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(line) as { id: string; method: string; params: any };
        fake.calls.push({ method: req.method, params: req.params });
        const fn = table.get(req.method);
        let out: unknown;
        if (!fn) {
          out = { id: req.id, error: { code: 'invalid_request', message: `unknown ${req.method}` } };
        } else {
          const r = await fn(req.params);
          out =
            r && typeof r === 'object' && 'error' in (r as object)
              ? { id: req.id, error: (r as { error: unknown }).error }
              : { id: req.id, result: r };
        }
        const text = JSON.stringify(out) + '\n';
        if (sock.destroyed) return;
        if (fake.splitResponses) {
          const mid = Math.floor(text.length / 2);
          sock.write(text.slice(0, mid));
          setTimeout(() => !sock.destroyed && sock.write(text.slice(mid)), 20);
        } else {
          sock.write(text);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return fake;
}
