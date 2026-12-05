import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { testConfig } from '../helpers/config.js';

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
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

  it('404 outside base', async () => {
    app = await buildApp({ config: testConfig(), staticDir: staticDir() });
    const r = await app.inject({ url: '/other', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(404);
  });

  async function echo(wsEcho: boolean): Promise<string> {
    const config = testConfig((t) => t.replace('ws_echo = false', `ws_echo = ${wsEcho}`));
    app = await buildApp({ config, staticDir: staticDir() });
    await app.ready();
    const attempt = (async () => {
      try {
        const ws = await app!.injectWS('/herdr/api/echo', { headers: { host: 'localhost:8080' } });
        return await new Promise<string>((resolve) => {
          ws.on('message', (d) => {
            resolve(String(d));
            ws.terminate();
          });
          ws.send('hi');
        });
      } catch {
        return 'error';
      }
    })();
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 1000));
    return Promise.race([attempt, timeout]);
  }

  it('echo route only when enabled', async () => {
    expect(await echo(false)).toMatch(/^(error|timeout)$/);
    await app?.close();
    app = null;
    expect(await echo(true)).toBe('hi');
  });
});
