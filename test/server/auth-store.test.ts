import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore, SESSION_TTL_MS } from '../../src/server/auth/sessions.js';
import { DeviceStore } from '../../src/server/auth/devices.js';
import { EnrollCodes } from '../../src/server/auth/enroll.js';
import { TokenBucket } from '../../src/server/auth/ratelimit.js';

const dir = () => join(mkdtempSync(join(tmpdir(), 'hw-auth-')), 'data');
const T0 = 1_800_000_000_000;

describe('auth stores', () => {
  it('session expiry', () => {
    const s = new SessionStore(join(dir(), 'sessions.json'));
    const token = s.create('dev-1', T0);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(SESSION_TTL_MS).toBe(2_592_000_000);
    expect(s.verify(token, T0 + SESSION_TTL_MS - 1)).toEqual({ deviceId: 'dev-1' });
    expect(s.verify(token, T0 + SESSION_TTL_MS)).toBeNull();
    expect(s.verify('not-a-token', T0)).toBeNull();
  });

  it('session file has no raw token', () => {
    const file = join(dir(), 'sessions.json');
    const s = new SessionStore(file);
    const token = s.create('dev-1', T0);
    expect(readFileSync(file, 'utf8')).not.toContain(token);
    expect(new SessionStore(file).verify(token, T0)).toEqual({ deviceId: 'dev-1' });
  });

  it('revoke device kills sessions', () => {
    const s = new SessionStore(join(dir(), 'sessions.json'));
    const a = s.create('dev-1', T0);
    const b = s.create('dev-2', T0);
    s.revokeDevice('dev-1');
    expect(s.verify(a, T0)).toBeNull();
    expect(s.verify(b, T0)).toEqual({ deviceId: 'dev-2' });
    s.revoke(b);
    expect(s.verify(b, T0)).toBeNull();
  });

  it('enroll lifecycle', () => {
    const file = join(dir(), 'enroll.json');
    const e = new EnrollCodes(file);
    expect(e.check('ABCD-EFGH', T0)).toBe('none');
    const code = e.issue(T0);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(e.check(code, T0)).toBe('ok');
    expect(e.check(code.toLowerCase().replace('-', ''), T0)).toBe('ok');
    expect(e.check(code, T0 + 10 * 60 * 1000)).toBe('expired');

    const code2 = e.issue(T0);
    for (let i = 0; i < 5; i++) expect(e.check('0000-0000', T0)).toBe('invalid');
    expect(e.check(code2, T0)).toBe('locked');

    const code3 = e.issue(T0);
    expect(new EnrollCodes(file).check(code3, T0)).toBe('ok');
    const pending = e.verify(code3, T0);
    if (pending.status !== 'ok') throw new Error('Test code was not valid');
    const next = new EnrollCodes(file).issue(T0);
    expect(e.consume(code3, pending.generation, T0)).toBe(false);
    const nextPending = e.verify(next, T0);
    if (nextPending.status !== 'ok') throw new Error('Replacement test code was not valid');
    expect(e.consume(next, nextPending.generation, T0)).toBe(true);
    expect(e.consume(next, nextPending.generation, T0)).toBe(false);
    expect(e.check(next, T0)).toBe('none');
  });

  it('devices', () => {
    const d = new DeviceStore(join(dir(), 'devices.json'));
    d.add({ id: 'cred-1', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: T0 });
    d.updateCounter('cred-1', 7);
    expect(d.get('cred-1')?.counter).toBe(7);
    expect(d.remove('我的手机')?.id).toBe('cred-1');
    expect(d.list()).toEqual([]);
    expect(d.remove('nope')).toBeNull();
  });

  it('a damaged device file is reported and never overwritten', () => {
    const file = join(dir(), 'devices.json');
    const d = new DeviceStore(file);
    d.add({ id: 'cred-1', name: '我的手机', publicKey: 'pk', counter: 0, createdAt: T0 });
    for (const damaged of ['[{"id":"cred-1"', '{}']) {
      writeFileSync(file, damaged);
      expect(() => d.get('cred-1')).toThrow(/devices\.json/);
      expect(() => d.add({ id: 'cred-2', name: '平板', publicKey: 'pk', counter: 0, createdAt: T0 })).toThrow(/devices\.json/);
      expect(readFileSync(file, 'utf8')).toBe(damaged);
    }
  });

  it('a damaged session file only signs everyone out', () => {
    const file = join(dir(), 'sessions.json');
    const s = new SessionStore(file);
    s.create('cred-1', T0);
    writeFileSync(file, 'not json');
    const token = s.create('cred-1', T0);
    expect(s.verify(token, T0)).toEqual({ deviceId: 'cred-1' });
  });

  it('perms', () => {
    const base = dir();
    const s = new SessionStore(join(base, 'sessions.json'));
    s.create('dev-1', T0);
    expect(statSync(join(base, 'sessions.json')).mode & 0o777).toBe(0o600);
    expect(statSync(base).mode & 0o777).toBe(0o700);
  });

  it('token bucket', () => {
    const b = new TokenBucket({ capacity: 10, refillPerMs: 10 / 60_000 });
    const results = Array.from({ length: 11 }, () => b.take(T0));
    expect(results.slice(0, 10).every(Boolean)).toBe(true);
    expect(results[10]).toBe(false);
    expect(b.take(T0 + 6000)).toBe(true);
    expect(b.take(T0 + 6000)).toBe(false);
    // Backward clock jump must not break refill or consume negative tokens.
    expect(b.take(T0 - 60_000)).toBe(false);
    expect(b.take(T0 + 12_000)).toBe(true);
  });

  it('bounds sessions per device and tolerates corrupt session JSON on verify', () => {
    const file = join(dir(), 'sessions.json');
    const s = new SessionStore(file);
    const tokens: string[] = [];
    for (let i = 0; i < 40; i++) tokens.push(s.create('dev-1', T0 + i));
    expect(s.verify(tokens[0]!, T0 + 100)).toBeNull();
    expect(s.verify(tokens.at(-1)!, T0 + 100)).toEqual({ deviceId: 'dev-1' });
    writeFileSync(file, '{corrupt');
    expect(s.verify(tokens.at(-1)!, T0 + 100)).toBeNull();
  });

  it('caches unchanged auth files in memory while immediately observing atomic CLI replacements and removals', () => {
    const base = dir();
    const devFile = join(base, 'devices.json');
    const sessFile = join(base, 'sessions.json');
    const gatewayDevices = new DeviceStore(devFile);
    const gatewaySessions = new SessionStore(sessFile);
    gatewayDevices.add({ id: 'cred-1', name: '测试手机', publicKey: 'pk', counter: 0, createdAt: T0 });
    const token = gatewaySessions.create('cred-1', T0);
    expect(gatewayDevices.get('cred-1')?.name).toBe('测试手机');
    expect(gatewaySessions.verify(token, T0)).toEqual({ deviceId: 'cred-1' });

    // Simulate a separate CLI process running revoke (atomic rename changes inode).
    new DeviceStore(devFile).remove('cred-1');
    new SessionStore(sessFile).revokeDevice('cred-1');
    expect(gatewayDevices.get('cred-1')).toBeNull();
    expect(gatewaySessions.verify(token, T0)).toBeNull();

    // Removing the file altogether is also observed immediately.
    gatewayDevices.add({ id: 'cred-2', name: '备用手机', publicKey: 'pk', counter: 0, createdAt: T0 });
    expect(gatewayDevices.get('cred-2')).not.toBeNull();
    rmSync(devFile);
    expect(gatewayDevices.get('cred-2')).toBeNull();
  });
});
