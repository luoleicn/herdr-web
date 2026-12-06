import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { authRoutes } from '../../src/server/http/auth-routes.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, staticDir, loginCookie, ORIGIN } from '../helpers/auth.js';

let app: FastifyInstance | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function setup() {
  const config = testConfig();
  const deps = authDeps(config);
  deps.verifier = { ...deps.verifier };
  app = await buildApp({ config, staticDir: staticDir(), plugins: [authRoutes(deps)] });
  return { app, deps, config };
}

function cookieAttrs(header: string | string[] | undefined): { value: string; attrs: string[] } {
  const raw = Array.isArray(header) ? header[0]! : header!;
  const [first, ...rest] = raw.split('; ');
  return { value: first!, attrs: rest.sort() };
}

const post = (url: string, payload: object, headers: Record<string, string> = ORIGIN) => ({
  method: 'POST' as const,
  url,
  payload,
  headers,
});

function auditActions(stateDir: string): string[] {
  try {
    return readFileSync(join(stateDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).action);
  } catch {
    return [];
  }
}

describe('auth routes', () => {
  it('cannot consume a replacement code after verification has started', async () => {
    const { app, deps } = await setup();
    const code = deps.enroll.issue(Date.now());
    const options = await app.inject(post('/herdr/api/auth/enroll/options', { code, deviceName: '测试手机' }));
    let replacement = '';
    deps.verifier.verifyRegistration = async () => {
      replacement = deps.enroll.issue(Date.now());
      return { id: 'fixture-credential', publicKey: 'fixture-key', counter: 0 };
    };
    const result = await app.inject(post('/herdr/api/auth/enroll/verify', { code, challengeId: options.json().challengeId, response: {} }));
    expect(result.json()).toEqual({ error: 'bad_code' });
    expect(deps.enroll.check(replacement, Date.now())).toBe('ok');
    expect(deps.devices.list()).toEqual([]);
  });

  it('enroll flow sets cookie', async () => {
    const { app, deps, config } = await setup();
    const code = deps.enroll.issue(Date.now());
    const r1 = await app.inject(post('/herdr/api/auth/enroll/options', { code, deviceName: '我的手机' }));
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toEqual({ options: { challenge: 'reg-chal' }, challengeId: expect.any(String) });
    const r2 = await app.inject(post('/herdr/api/auth/enroll/verify', { code, challengeId: r1.json().challengeId, response: { ok: true } }));
    expect(r2.statusCode).toBe(200);
    const c = cookieAttrs(r2.headers['set-cookie']);
    expect(c.value).toMatch(/^hw_session=[A-Za-z0-9_-]{43}$/);
    expect(c.attrs).toEqual(['HttpOnly', 'Max-Age=2592000', 'Path=/herdr', 'SameSite=Strict', 'Secure']);
    expect(deps.devices.list()).toHaveLength(1);
    expect(deps.devices.list()[0]!.name).toBe('我的手机');
    expect(deps.enroll.check(code, Date.now())).toBe('none');
    expect(auditActions(config.paths.stateDir)).toContain('enroll');
  });

  it('enroll wrong code', async () => {
    const { app, deps } = await setup();
    deps.enroll.issue(Date.now());
    for (let i = 0; i < 5; i++) {
      const r = await app.inject(post('/herdr/api/auth/enroll/options', { code: '0000-0000', deviceName: 'x' }));
      expect(r.json()).toEqual({ error: 'bad_code' });
    }
    const r = await app.inject(post('/herdr/api/auth/enroll/options', { code: '0000-0000', deviceName: 'x' }));
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'code_locked' });
  });

  it('bad origin', async () => {
    const { app } = await setup();
    const r = await app.inject(
      post('/herdr/api/auth/login/options', {}, { origin: 'https://evil.test', host: 'example.com' }),
    );
    expect(r.statusCode).toBe(403);
    expect(r.json()).toEqual({ error: 'bad_origin' });
    const r2 = await app.inject(post('/herdr/api/auth/login/options', {}, { host: 'example.com' }));
    expect(r2.statusCode).toBe(403);
  });

  it('login flow', async () => {
    const { app, deps, config } = await setup();
    deps.devices.add({ id: 'cred-1', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    const r1 = await app.inject(post('/herdr/api/auth/login/options', {}));
    const { challengeId, options } = r1.json();
    expect(options).toEqual({ challenge: 'auth-chal' });
    const r2 = await app.inject(
      post('/herdr/api/auth/login/verify', { challengeId, response: { id: 'cred-1', ok: true } }),
    );
    expect(r2.statusCode).toBe(200);
    expect(cookieAttrs(r2.headers['set-cookie']).value).toMatch(/^hw_session=/);
    expect(deps.devices.get('cred-1')!.counter).toBe(9);
    expect(auditActions(config.paths.stateDir)).toContain('login');
  });

  it('login failures', async () => {
    const { app, deps } = await setup();
    deps.devices.add({ id: 'cred-1', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    const bad = await app.inject(post('/herdr/api/auth/login/verify', { challengeId: 'nope', response: { id: 'cred-1', ok: true } }));
    expect(bad.json()).toEqual({ error: 'bad_challenge' });
    const { challengeId } = (await app.inject(post('/herdr/api/auth/login/options', {}))).json();
    const unknown = await app.inject(post('/herdr/api/auth/login/verify', { challengeId, response: { id: 'x', ok: true } }));
    expect(unknown.json()).toEqual({ error: 'unknown_device' });
    const { challengeId: c2 } = (await app.inject(post('/herdr/api/auth/login/options', {}))).json();
    const failed = await app.inject(post('/herdr/api/auth/login/verify', { challengeId: c2, response: { id: 'cred-1', ok: false } }));
    expect(failed.json()).toEqual({ error: 'verify_failed' });
  });

  it('isolates enrollment and login rate limits and protects active enroll verification from noise', async () => {
    const { app, deps } = await setup();
    deps.devices.add({ id: 'cred-1', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    const code = deps.enroll.issue(Date.now());
    const started = await app.inject(post('/herdr/api/auth/enroll/options', { code, deviceName: '新手机' }));
    expect(started.statusCode).toBe(200);

    // Exhaust the enrollment bucket with unauthenticated noise; pending enroll/verify with valid challengeId still succeeds.
    const enroll: number[] = [];
    for (let i = 0; i < 10; i++) {
      enroll.push((await app.inject(post('/herdr/api/auth/enroll/verify', { code: 'x', challengeId: 'wrong', response: {} }))).statusCode);
    }
    expect(enroll.at(-1)).toBe(429);
    const completed = await app.inject(post('/herdr/api/auth/enroll/verify', {
      code, challengeId: started.json().challengeId, response: { ok: true },
    }));
    expect(completed.statusCode).toBe(200);

    // Login has its own dedicated bucket: unaffected by exhausted enroll bucket, and bounded well below MAX_CHALLENGES.
    const firstLogin = await app.inject(post('/herdr/api/auth/login/options', {}));
    expect(firstLogin.statusCode).toBe(200);
    const loginStatuses: number[] = [];
    for (let i = 0; i < 60; i++) {
      loginStatuses.push((await app.inject(post('/herdr/api/auth/login/options', {}))).statusCode);
    }
    expect(loginStatuses.slice(0, 59).every((c) => c === 200)).toBe(true);
    expect(loginStatuses[59]).toBe(429);
  });

  it('enrolled device names are unique', async () => {
    const { app, deps } = await setup();
    deps.devices.add({ id: 'cred-0', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: 1 });
    const code = deps.enroll.issue(Date.now());
    const options = await app.inject(post('/herdr/api/auth/enroll/options', { code, deviceName: '我的手机' }));
    await app.inject(post('/herdr/api/auth/enroll/verify', { code, challengeId: options.json().challengeId, response: { ok: true } }));
    expect(deps.devices.list().map((d) => d.name).sort()).toEqual(['我的手机', '我的手机 2']);
  });

  it('me', async () => {
    const { app, deps } = await setup();
    const anon = await app.inject({ url: '/herdr/api/me', headers: { host: 'example.com' } });
    expect(anon.json()).toEqual({ authenticated: false, displayName: 'my-workstation' });
    const cookie = loginCookie(deps);
    const me = await app.inject({ url: '/herdr/api/me', headers: { host: 'example.com', cookie } });
    expect(me.json()).toEqual({ authenticated: true, deviceName: '我的手机', displayName: 'my-workstation' });
  });

  it('revoked device is logged out', async () => {
    const { app, deps } = await setup();
    const cookie = loginCookie(deps);
    deps.devices.remove('我的手机');
    const me = await app.inject({ url: '/herdr/api/me', headers: { host: 'example.com', cookie } });
    expect(me.json().authenticated).toBe(false);
  });

  it('logout', async () => {
    const { app, deps } = await setup();
    const cookie = loginCookie(deps);
    const r = await app.inject({ method: 'POST', url: '/herdr/api/auth/logout', payload: {}, headers: { ...ORIGIN, cookie } });
    expect(r.json()).toEqual({ ok: true });
    const me = await app.inject({ url: '/herdr/api/me', headers: { host: 'example.com', cookie } });
    expect(me.json().authenticated).toBe(false);
  });
});
