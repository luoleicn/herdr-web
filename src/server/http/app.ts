import Fastify, { type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCookie from '@fastify/cookie';
import type { Config } from '../config.js';
import { applySecurity } from './security.js';

export interface BuildAppOptions {
  config: Config;
  staticDir: string;
  plugins?: FastifyPluginAsync[];
}

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = opts;
  const base = config.basePath;
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 64 * 1024 });

  applySecurity(app, config);
  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket);

  app.get(base, async (_req, reply) => reply.code(301).redirect(`${base}/`));
  app.get(`${base}/healthz`, async () => ({ ok: true }));

  if (config.debug.wsEcho) {
    app.get(`${base}/api/echo`, { websocket: true }, (socket) => {
      socket.on('message', (data) => socket.send(String(data)));
    });
  }

  for (const plugin of opts.plugins ?? []) {
    await app.register(plugin, { prefix: base });
  }

  await app.register(fastifyStatic, { root: opts.staticDir, prefix: `${base}/`, index: ['index.html'] });
  return app;
}
