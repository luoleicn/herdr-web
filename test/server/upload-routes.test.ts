import { describe, it, expect, afterEach } from 'vitest';
import { request, type IncomingMessage } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { uploadRoutes } from '../../src/server/http/upload-routes.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, staticDir } from '../helpers/auth.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function setup() {
  const config = testConfig();
  const auth = authDeps(config);
  const uploads = new UploadStore({ root: config.paths.uploadDir });
  app = await buildApp({ config, staticDir: staticDir(), plugins: [uploadRoutes({ ...auth, uploads })] });
  // 沙箱里本机 TCP 连接不可用：用 Unix 套接字跑一个真实的服务器，才能验证边收边写和提前拒绝
  const port = join(mkdtempSync(join(tmpdir(), 'hw-sock-')), 'gw.sock');
  await app.listen({ path: port });
  const cookie = loginCookie(auth);
  const audit = () => readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8');
  return { port, cookie, config, audit };
}

type Sent = { status: number; body: string; headers: IncomingMessage['headers'] };

/** 只发请求头和给定的数据，不一定发完：用来确认网关在收到数据之前就拒绝。 */
function send(port: string, opts: { path?: string; headers?: Record<string, string>; data?: Buffer; end?: boolean; signal?: AbortSignal }): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: port, method: 'POST', signal: opts.signal, path: opts.path ?? '/herdr/api/uploads?kind=file',
      headers: { host: 'example.com', 'content-type': 'application/octet-stream', 'x-herdr-upload-name': 'a.txt', ...opts.headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    if (opts.data) req.write(opts.data);
    if (opts.end !== false) req.end();
  });
}

async function waitFor(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(ok()).toBe(true);
}

const authed = (cookie: string, extra: Record<string, string> = {}) => ({ cookie, origin: 'https://example.com', ...extra });

describe('upload route', () => {
  it('saves an image for a signed-in phone and returns an opaque id', async () => {
    const { port, cookie, config, audit } = await setup();
    const r = await send(port, { path: '/herdr/api/uploads?kind=image', headers: authed(cookie, { 'content-length': String(PNG.length), 'x-herdr-upload-name': 'shot.jpg' }), data: PNG });
    expect(r.status).toBe(200);
    const saved = JSON.parse(r.body);
    expect(saved).toMatchObject({ name: 'shot.png', size: PNG.length, kind: 'image' });
    expect(r.body).not.toContain(config.paths.uploadDir);
    expect(readdirSync(config.paths.uploadDir)).toHaveLength(1);
    expect(audit()).toContain(`"action":"upload","kind":"image","size":${PNG.length},"outcome":"done"`);
    expect(audit()).not.toContain('shot');
  });

  it('refuses before reading the body when the phone is not signed in, cross-origin, too large or without a length', async () => {
    const { port, cookie, config } = await setup();
    const big = String(9 * 1024 * 1024);
    const cases: Array<[Record<string, string>, number, string]> = [
      [{ 'content-length': big, origin: 'https://example.com' }, 401, 'unauthorized'],
      [{ cookie, origin: 'https://attacker.example', 'content-length': '4' }, 403, 'bad_origin'],
      [authed(cookie, { 'content-length': big }), 413, 'too_large'],
      [authed(cookie, { 'transfer-encoding': 'chunked' }), 411, 'length_required'],
    ];
    for (const [headers, status, error] of cases) {
      const path = '/herdr/api/uploads?kind=image';
      const r = await send(port, { path, headers, data: Buffer.from('x'), end: false });
      expect([r.status, JSON.parse(r.body).error]).toEqual([status, error]);
      expect(r.headers.connection).toBe('close');
    }
    expect(existsSync(config.paths.uploadDir) ? readdirSync(config.paths.uploadDir).length : 0).toBe(0);
  });

  it('takes the file name from a header so it never appears in request lines or server logs', async () => {
    const { port, cookie } = await setup();
    const named = await send(port, { headers: authed(cookie, { 'content-length': '1', 'x-herdr-upload-name': encodeURIComponent('构建 日志.log') }), data: Buffer.from('x') });
    expect([named.status, JSON.parse(named.body).name]).toEqual([200, '构建 日志.log']);
    for (const name of ['', '%E0%A4%A', encodeURIComponent('x'.repeat(401))]) {
      const r = await send(port, { headers: authed(cookie, { 'content-length': '1', 'x-herdr-upload-name': name }), data: Buffer.from('x') });
      expect([r.status, JSON.parse(r.body).error]).toEqual([400, 'bad_request']);
    }
    const query = await send(port, { path: '/herdr/api/uploads?kind=file&name=a.txt', headers: authed(cookie, { 'content-length': '1' }), data: Buffer.from('x') });
    expect(query.status).toBe(400);
  });

  it('rejects an unknown kind and a body that is not an image', async () => {
    const { port, cookie } = await setup();
    const kind = await send(port, { path: '/herdr/api/uploads?kind=video', headers: authed(cookie, { 'content-length': '1' }), data: Buffer.from('x') });
    expect(kind.status).toBe(400);
    const fake = await send(port, { path: '/herdr/api/uploads?kind=image', headers: authed(cookie, { 'content-length': '6' }), data: Buffer.from('<html>') });
    expect([fake.status, JSON.parse(fake.body).error]).toEqual([415, 'not_image']);
    const wrongType = await send(port, { headers: authed(cookie, { 'content-type': 'application/json', 'content-length': '2' }), data: Buffer.from('{}') });
    expect(wrongType.status).toBe(415);
    const after = await send(port, { headers: authed(cookie, { 'content-length': '1' }), data: Buffer.from('x') });
    expect(after.status).toBe(200);
  });

  it('allows two uploads at a time, asks a third to wait, and removes half-sent uploads', async () => {
    const { port, cookie, config } = await setup();
    const stop = new AbortController();
    const slow = () => send(port, { headers: authed(cookie, { 'content-length': '10' }), data: Buffer.from('12345'), end: false, signal: stop.signal }).catch(() => null);
    const pending = [slow(), slow()];
    await waitFor(() => existsSync(config.paths.uploadDir) && readdirSync(config.paths.uploadDir).length === 2);
    const third = await send(port, { headers: authed(cookie, { 'content-length': '1' }), data: Buffer.from('x') });
    expect([third.status, JSON.parse(third.body).error]).toEqual([503, 'upload_busy']);
    stop.abort();
    await Promise.all(pending);
    await waitFor(() => readdirSync(config.paths.uploadDir).length === 0);
    const after = await send(port, { headers: authed(cookie, { 'content-length': '1' }), data: Buffer.from('x') });
    expect(after.status).toBe(200);
  });
});
