import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';

export const SESSION_COOKIE = 'hw_session';

declare module 'fastify' {
  interface FastifyRequest {
    deviceId?: string;
  }
}

/** 只用到校验令牌和确认设备还在：远程机器上的助手进程没有登录，换成信任网关转来的设备标识。 */
export interface SessionDeps {
  sessions: Pick<SessionStore, 'verify'>;
  devices: { get(id: string): unknown };
  now?: () => number;
}

export function cookieFromHeader(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === SESSION_COOKIE) return v.join('=');
  }
  return null;
}

/** 校验会话令牌并确认设备仍然存在（被吊销的设备立即失效）。 */
export function deviceForToken(token: string | null | undefined, d: SessionDeps): string | null {
  if (!token) return null;
  const v = d.sessions.verify(token, (d.now ?? Date.now)());
  if (!v || !d.devices.get(v.deviceId)) return null;
  return v.deviceId;
}

export function requireSession(d: SessionDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const deviceId = deviceForToken(req.cookies?.[SESSION_COOKIE], d);
    if (!deviceId) return reply.code(401).send({ error: 'unauthorized' });
    req.deviceId = deviceId;
  };
}

export function requireSameOrigin(config: Config) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    if (req.headers.origin !== config.publicOrigin) return reply.code(403).send({ error: 'bad_origin' });
  };
}
