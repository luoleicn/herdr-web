import { describe, it, expect, afterEach } from 'vitest';
import { brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { createErrorLog } from '../../src/server/errlog.js';
import { testConfig } from '../helpers/config.js';

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  "connect-src 'self' wss://example.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function staticDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-static-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>t</title>INDEX');
  return dir;
}

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

describe('gateway app', () => {
  it('rejects unknown host', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/herdr/healthz', headers: { host: 'evil.test' } });
    expect(r.statusCode).toBe(400);
  });

  it('allows configured hosts', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    for (const host of ['example.com', '127.0.0.1:8080', 'localhost:8080']) {
      const r = await app.inject({ url: '/herdr/healthz', headers: { host } });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ ok: true });
    }
  });

  it('keeps idle proxy connections for ten minutes, and they do not hold up a shutdown', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const agent = new Agent({ keepAlive: true });
    const keepAlive = await new Promise((done, fail) => {
      get({ port, host: '127.0.0.1', path: '/herdr/healthz', agent, headers: { host: 'example.com' } }, (res) => {
        res.resume().on('end', () => done(res.headers['keep-alive']));
      }).on('error', fail);
    });
    expect(keepAlive).toBe('timeout=600');
    const started = Date.now();
    await app.close();
    app = null;
    expect(Date.now() - started).toBeLessThan(1000);
    agent.destroy();
  });

  it('distinguishes liveness from readiness', async () => {
    let ready = false;
    app = await buildApp({ config: testConfig(), staticDir: staticDir(), readiness: async () => ready });
    const headers = { host: 'example.com' };
    expect((await app.inject({ url: '/herdr/healthz', headers })).statusCode).toBe(200);
    const unavailable = await app.inject({ url: '/herdr/readyz', headers });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.headers['cache-control']).toBe('no-store');
    ready = true;
    expect((await app.inject({ url: '/herdr/readyz', headers })).statusCode).toBe(200);
  });

  it('allows the configured public HTTPS port and uses it in the WebSocket CSP', async () => {
    const config = testConfig((t) => t.replace('https://example.com', 'https://example.com:8443'));
    app = await buildApp({ config, staticDir: staticDir() });
    const result = await app.inject({ url: '/herdr/', headers: { host: 'example.com:8443' } });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-security-policy']).toContain("connect-src 'self' wss://example.com:8443;");
  });

  it('redirects bare base', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/herdr', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(301);
    expect(r.headers.location).toBe('/herdr/');
  });

  it('security headers', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/herdr/', headers: { host: 'example.com' } });
    expect(r.headers['content-security-policy']).toBe(CSP);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
  });

  it('serves static index', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/herdr/', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('INDEX');
  });

  it('negotiates precompressed bundles and caches only fingerprinted assets indefinitely', async () => {
    const dir = staticDir();
    mkdirSync(join(dir, 'assets'));
    const name = 'assets/main-testHASH.js';
    writeFileSync(join(dir, name), 'fixture');
    writeFileSync(join(dir, name + '.gz'), gzipSync('fixture'));
    app = await buildApp({ config: testConfig(), staticDir: dir });
    const headers = { host: 'example.com' };
    const url = '/herdr/' + name;
    const compressed = await app.inject({ url, headers: { ...headers, 'accept-encoding': 'br, gzip' } });
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(compressed.headers.vary).toMatch(/accept-encoding/i);
    expect(compressed.headers['cache-control']).toContain('immutable');
    expect(gunzipSync(compressed.rawPayload).toString()).toBe('fixture');
    const plain = await app.inject({ url, headers });
    expect(plain.body).toBe('fixture');
    expect(plain.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ url: '/herdr/', headers })).headers['cache-control']).toBe('no-cache');
  });

  it('compresses large API JSON with brotli when the client accepts it, otherwise with gzip', async () => {
    const body = { items: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, text: '合成消息' })) };
    app = await buildApp({
      config: testConfig(), staticDir: staticDir(),
      plugins: [async (a) => { a.get('/api/large', async () => body); }],
    });
    const url = '/herdr/api/large';
    const get = (encoding?: string) => app!.inject({
      url, headers: { host: 'example.com', ...(encoding ? { 'accept-encoding': encoding } : {}) },
    });
    const plainSize = Buffer.byteLength(JSON.stringify(body));
    // 手机浏览器在 HTTPS 下发的就是这一串
    for (const encoding of ['gzip, deflate, br', 'br', 'gzip;q=0, br', 'BR;q=0.5']) {
      const small = await get(encoding);
      expect(small.headers['content-encoding']).toBe('br');
      expect(small.headers['content-type']).toContain('application/json');
      expect(small.headers['cache-control']).toBe('no-store');
      expect(small.headers.vary).toMatch(/accept-encoding/i);
      expect(Number(small.headers['content-length'])).toBe(small.rawPayload.length);
      expect(small.rawPayload.length).toBeLessThan(plainSize / 4);
      expect(JSON.parse(brotliDecompressSync(small.rawPayload).toString())).toEqual(body);
    }
    for (const encoding of ['gzip', 'gzip, deflate', 'br;q=0, gzip', 'br;q=0.0, gzip;q=1']) {
      const zipped = await get(encoding);
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(Number(zipped.headers['content-length'])).toBe(zipped.rawPayload.length);
      expect(JSON.parse(gunzipSync(zipped.rawPayload).toString())).toEqual(body);
    }
    for (const encoding of [undefined, 'identity', 'deflate', 'gzip;q=0', 'br;q=0, gzip;q=0']) {
      const plain = await get(encoding);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.headers.vary).toMatch(/accept-encoding/i);
      expect(plain.json()).toEqual(body);
    }
  });

  it('leaves small JSON and binary API responses uncompressed', async () => {
    const image = Buffer.alloc(4096, 1);
    app = await buildApp({
      config: testConfig(), staticDir: staticDir(),
      plugins: [async (a) => {
        a.get('/api/small', async () => ({ ok: true }));
        a.get('/api/image', async (_req, reply) => reply.type('image/png').send(image));
      }],
    });
    const headers = { host: 'example.com', 'accept-encoding': 'br, gzip' };
    const small = await app.inject({ url: '/herdr/api/small', headers });
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(small.json()).toEqual({ ok: true });
    const binary = await app.inject({ url: '/herdr/api/image', headers });
    expect(binary.headers['content-encoding']).toBeUndefined();
    expect(binary.rawPayload.equals(image)).toBe(true);
  });

  it('404 outside base', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/other', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(404);
  });

  it('answers an unexpected failure without its message and logs where it happened', async () => {
    const lines: string[] = [];
    app = await buildApp({
      config: testConfig(), staticDir: staticDir(), errorLog: createErrorLog({ write: (l) => lines.push(l) }),
      plugins: [async (a) => {
        a.get('/api/broken', async () => { throw Object.assign(new Error('/home/someone/private'), { code: 'EACCES' }); });
      }],
    });
    const r = await app.inject({ url: '/herdr/api/broken', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: 'internal' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^herdr-web: GET \/herdr\/api\/broken failed: Error EACCES/);
  });

  it('has no echo route', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/herdr/api/echo', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(404);
  });
});
