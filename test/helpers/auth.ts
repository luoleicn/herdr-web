import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../src/server/config.js';
import { SessionStore } from '../../src/server/auth/sessions.js';
import { DeviceStore } from '../../src/server/auth/devices.js';
import { EnrollCodes } from '../../src/server/auth/enroll.js';
import { TokenBucket } from '../../src/server/auth/ratelimit.js';
import { AuditLog } from '../../src/server/audit.js';
import type { PasskeyVerifier } from '../../src/server/auth/webauthn.js';

export function staticDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-static-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html>INDEX');
  return dir;
}

/** 桩 verifier：response.ok === true 时验证通过。 */
export const stubVerifier: PasskeyVerifier = {
  registrationOptions: async () => ({ options: { challenge: 'reg-chal' }, challenge: 'reg-chal' }),
  verifyRegistration: async ({ response }) =>
    (response as { ok?: boolean }).ok ? { id: 'cred-1', publicKey: 'pk', counter: 0 } : null,
  authenticationOptions: async () => ({ options: { challenge: 'auth-chal' }, challenge: 'auth-chal' }),
  verifyAuthentication: async ({ response }) => ((response as { ok?: boolean }).ok ? { newCounter: 9 } : null),
};

export function authDeps(config: Config) {
  const d = config.paths.dataDir;
  return {
    config,
    devices: new DeviceStore(join(d, 'devices.json')),
    sessions: new SessionStore(join(d, 'sessions.json')),
    enroll: new EnrollCodes(join(d, 'enroll.json')),
    limiter: new TokenBucket({ capacity: 10, refillPerMs: 10 / 60_000 }),
    verifier: stubVerifier,
    audit: new AuditLog(join(config.paths.stateDir, 'audit.log')),
  };
}

/** 直接造一个已登录设备并返回 Cookie 头。 */
export function loginCookie(deps: ReturnType<typeof authDeps>, name = '我的手机'): string {
  deps.devices.add({ id: `cred-${name}`, name, publicKey: 'pk', counter: 0, createdAt: Date.now() });
  return `hw_session=${deps.sessions.create(`cred-${name}`, Date.now())}`;
}

export const ORIGIN = { origin: 'https://example.com', host: 'example.com' };
