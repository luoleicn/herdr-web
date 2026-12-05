import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { buildApp } from './http/app.js';

const root = resolve(import.meta.dirname, '../..');

export function resolveStaticDir(): string {
  const web = resolve(root, 'dist/web');
  return existsSync(resolve(web, 'index.html')) ? web : resolve(root, 'static-check');
}

export async function startServer(config: Config): Promise<FastifyInstance> {
  const app = await buildApp({ config, staticDir: resolveStaticDir() });
  await app.listen({ host: config.gateway.host, port: config.gateway.port });
  return app;
}
