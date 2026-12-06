import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';

export function allowedHosts(config: Config): Set<string> {
  const p = config.gateway.port;
  const origin = new URL(config.publicOrigin);
  const defaultPort = origin.protocol === 'https:' ? '443' : '80';
  return new Set([origin.host, `${origin.hostname}:${origin.port || defaultPort}`, `127.0.0.1:${p}`, `localhost:${p}`]);
}

export function contentSecurityPolicy(config: Config): string {
  const live = new URL(config.publicOrigin);
  live.protocol = live.protocol === 'https:' ? 'wss:' : 'ws:';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    `connect-src 'self' ${live.origin}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** Host 白名单 + 安全响应头。直接挂在根实例上（不经 fastify-plugin 封装也会作用于全部路由）。 */
export function applySecurity(app: FastifyInstance, config: Config): void {
  const hosts = allowedHosts(config);
  const csp = contentSecurityPolicy(config);
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host?.toLowerCase() ?? '';
    if (!hosts.has(host)) {
      return reply.code(400).send({ error: 'bad_host' });
    }
  });
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('content-security-policy', csp);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (req.url.startsWith(`${config.basePath}/api/`)) reply.header('cache-control', 'no-store');
    return payload;
  });
}
