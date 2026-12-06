import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { Config } from '../config.js';
import type { AuditLog } from '../audit.js';
import type { DeviceStore } from '../auth/devices.js';
import type { EnrollCheck, EnrollCodes } from '../auth/enroll.js';
import { TokenBucket } from '../auth/ratelimit.js';
import { SESSION_TTL_MS, type SessionStore } from '../auth/sessions.js';
import type { PasskeyVerifier } from '../auth/webauthn.js';
import { SESSION_COOKIE, deviceForToken, requireSameOrigin, requireSession } from './guard.js';

export interface AuthDeps {
  config: Config;
  devices: DeviceStore;
  sessions: SessionStore;
  enroll: EnrollCodes;
  limiter: TokenBucket;
  loginLimiter?: TokenBucket;
  verifier: PasskeyVerifier;
  audit: AuditLog;
  now?: () => number;
}

const CHALLENGE_TTL_MS = 60_000;
const MAX_CHALLENGES = 1000;
const ENROLL_PENDING_TTL_MS = 5 * 60_000;
const LOGIN_BUCKET_CAPACITY = 60;

export function authRoutes(d: AuthDeps): FastifyPluginAsync {
  const now = d.now ?? Date.now;
  const origin = requireSameOrigin(d.config);
  const loginBucket = d.loginLimiter ?? new TokenBucket({ capacity: LOGIN_BUCKET_CAPACITY, refillPerMs: LOGIN_BUCKET_CAPACITY / 60_000 });
  const challenges = new Map<string, { challenge: string; expiresAt: number }>();
  let pendingEnroll: { id: string; generation: string; challenge: string; deviceName: string; expiresAt: number } | null = null;

  const enrollLimited = async (_req: unknown, reply: FastifyReply) => {
    if (!d.limiter.take(now())) return reply.code(429).send({ error: 'rate_limited' });
  };

  const loginLimited = async (_req: unknown, reply: FastifyReply) => {
    if (!loginBucket.take(now())) return reply.code(429).send({ error: 'rate_limited' });
  };

  function setSession(reply: FastifyReply, deviceId: string): void {
    reply.setCookie(SESSION_COOKIE, d.sessions.create(deviceId, now()), {
      path: d.config.basePath,
      httpOnly: true,
      secure: d.config.publicOrigin.startsWith('https:'),
      sameSite: 'strict',
      maxAge: SESSION_TTL_MS / 1000,
    });
  }

  function codeError(reply: FastifyReply, status: EnrollCheck) {
    return reply.code(400).send({ error: status === 'locked' ? 'code_locked' : 'bad_code' });
  }

  return async (app) => {
    app.get('/api/me', async (req) => {
      const deviceId = deviceForToken(req.cookies[SESSION_COOKIE], d);
      const device = deviceId ? d.devices.get(deviceId) : null;
      return device
        ? { authenticated: true, deviceName: device.name, displayName: d.config.displayName }
        : { authenticated: false, displayName: d.config.displayName };
    });

    app.post<{ Body: { code?: unknown; deviceName?: unknown } }>(
      '/api/auth/enroll/options',
      { preHandler: [origin, enrollLimited] },
      async (req, reply) => {
        const code = typeof req.body?.code === 'string' ? req.body.code : '';
        const verification = d.enroll.verify(code, now());
        if (verification.status !== 'ok') return codeError(reply, verification.status);
        const raw = typeof req.body?.deviceName === 'string' ? req.body.deviceName.trim() : '';
        const deviceName = (raw || '我的手机').slice(0, 40);
        const { options, challenge } = await d.verifier.registrationOptions({ rpId: d.config.rpId, userName: deviceName });
        if (!d.enroll.isCurrent(verification.generation, now())) return codeError(reply, 'invalid');
        const id = randomBytes(16).toString('base64url');
        pendingEnroll = {
          id, generation: verification.generation, challenge, deviceName,
          expiresAt: Math.min(verification.expiresAt, now() + ENROLL_PENDING_TTL_MS),
        };
        return { options, challengeId: id };
      },
    );

    app.post<{ Body: { code?: unknown; challengeId?: unknown; response?: unknown } }>(
      '/api/auth/enroll/verify',
      { preHandler: [origin] },
      async (req, reply) => {
        const t = now();
        const pending = pendingEnroll;
        if (!pending || pending.expiresAt <= t || pending.id !== req.body?.challengeId) {
          if (!d.limiter.take(t)) return reply.code(429).send({ error: 'rate_limited' });
          return reply.code(400).send({ error: 'bad_challenge' });
        }
        if (!d.enroll.isCurrent(pending.generation, t)) return codeError(reply, 'invalid');
        const code = typeof req.body?.code === 'string' ? req.body.code : '';
        const verification = d.enroll.verify(code, t);
        if (verification.status !== 'ok') return codeError(reply, verification.status);
        if (pending.generation !== verification.generation) {
          return reply.code(400).send({ error: 'bad_challenge' });
        }
        pendingEnroll = null;
        const cred = await d.verifier.verifyRegistration({
          response: req.body?.response,
          challenge: pending.challenge,
          origin: d.config.publicOrigin,
          rpId: d.config.rpId,
        });
        if (!cred) return reply.code(400).send({ error: 'verify_failed' });
        if (pending.expiresAt <= now() || !d.enroll.consume(code, pending.generation, now())) return codeError(reply, 'invalid');
        d.devices.add({ ...cred, name: d.devices.uniqueName(pending.deviceName), createdAt: now() });
        d.audit.write({ deviceId: cred.id, action: 'enroll' });
        setSession(reply, cred.id);
        return { ok: true };
      },
    );

    app.post('/api/auth/login/options', { preHandler: [origin, loginLimited] }, async () => {
      const { options, challenge } = await d.verifier.authenticationOptions({ rpId: d.config.rpId });
      const challengeId = randomBytes(16).toString('base64url');
      const t = now();
      for (const [k, v] of challenges) if (v.expiresAt <= t) challenges.delete(k);
      challenges.set(challengeId, { challenge, expiresAt: t + CHALLENGE_TTL_MS });
      while (challenges.size > MAX_CHALLENGES) challenges.delete(challenges.keys().next().value!);
      return { challengeId, options };
    });

    app.post<{ Body: { challengeId?: unknown; response?: { id?: unknown } } }>(
      '/api/auth/login/verify',
      { preHandler: [origin, loginLimited] },
      async (req, reply) => {
        const id = typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
        const pending = challenges.get(id);
        challenges.delete(id);
        if (!pending || pending.expiresAt <= now()) return reply.code(400).send({ error: 'bad_challenge' });
        const credId = typeof req.body?.response?.id === 'string' ? req.body.response.id : '';
        const device = d.devices.get(credId);
        if (!device) return reply.code(400).send({ error: 'unknown_device' });
        const r = await d.verifier.verifyAuthentication({
          response: req.body?.response,
          challenge: pending.challenge,
          origin: d.config.publicOrigin,
          rpId: d.config.rpId,
          device,
        });
        if (!r) return reply.code(400).send({ error: 'verify_failed' });
        d.devices.updateCounter(device.id, r.newCounter);
        d.audit.write({ deviceId: device.id, action: 'login' });
        setSession(reply, device.id);
        return { ok: true };
      },
    );

    app.post('/api/auth/logout', { preHandler: [origin, requireSession(d)] }, async (req, reply) => {
      const token = req.cookies[SESSION_COOKIE];
      if (token) d.sessions.revoke(token);
      d.audit.write({ deviceId: req.deviceId ?? null, action: 'logout' });
      reply.clearCookie(SESSION_COOKIE, { path: d.config.basePath });
      return { ok: true };
    });
  };
}
